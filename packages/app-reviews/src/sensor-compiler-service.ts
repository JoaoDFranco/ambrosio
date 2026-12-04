// SPDX-License-Identifier: Apache-2.0
// Sensor compiler: turns a confirmed review preference into a deterministic sensor, replays it
// over clean merged pull requests and activates it only when the false-positive rate is low.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, sha256Hex, type AppError, type Result } from '@ambrosio/kernel';
import {
  compileSensor,
  runSensors,
  type ChangedFile,
  type SensorHit,
  type SensorRule,
} from '@ambrosio/sensor-dsl';

import type {
  CompiledSensorRepository,
  CompiledSensorRow,
  MergedPrCorpus,
  PreferenceEvidence,
  SyntaxEngineSource,
} from './ports/sensors';

export const SENSOR_MIN_CONFIRMED_INSTANCES = 3;
export const SENSOR_REPLAY_PRS = 50;
export const SENSOR_MAX_FP_RATE = 0.02;

export type SensorCompilerPorts = {
  readonly sensors: CompiledSensorRepository;
  readonly evidence: PreferenceEvidence;
  readonly corpus: MergedPrCorpus;
  readonly syntax: SyntaxEngineSource;
};

export type SensorRunRole = 'writer_preflight' | 'reviewer_cockpit';

export type StageSensorInput = {
  readonly preferenceKey: string;
  readonly rules: readonly SensorRule[];
  readonly origin: CompiledSensorRow['origin'];
};

/** Compiles, replays and runs sensors. No step calls a model. */
export class SensorCompilerService {
  private readonly deps: AppDeps;
  private readonly ports: SensorCompilerPorts;

  constructor(deps: AppDeps, ports: SensorCompilerPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async stage(
    ctx: UseCaseContext,
    input: StageSensorInput,
  ): Promise<Result<CompiledSensorRow, AppError>> {
    const eligible = await this.deps.uow.read(async (tx) => {
      if (input.origin === 'debate_constraint') {
        return ok(true);
      }
      const confirmed = await this.ports.evidence.confirmedInstances(tx, input.preferenceKey);
      if (!confirmed.ok) {
        return err(confirmed.error);
      }
      if (confirmed.value >= SENSOR_MIN_CONFIRMED_INSTANCES) {
        return ok(true);
      }
      const locked = await this.ports.evidence.isOwnerLocked(tx, input.preferenceKey);
      if (!locked.ok) {
        return err(locked.error);
      }
      return ok(locked.value);
    });
    if (!eligible.ok) {
      return err(eligible.error);
    }
    if (!eligible.value) {
      return err(
        appError(
          'precondition_failed',
          'a sensor needs three confirmed review instances or an owner lock',
          { preferenceKey: input.preferenceKey, required: SENSOR_MIN_CONFIRMED_INSTANCES },
        ),
      );
    }
    if (input.origin === 'owner_lock') {
      const locked = await this.deps.uow.read((tx) =>
        this.ports.evidence.isOwnerLocked(tx, input.preferenceKey),
      );
      if (!locked.ok || !locked.value) {
        return err(appError('precondition_failed', 'origin does not match owner lock evidence'));
      }
    } else if (input.origin === 'confirmed_instances') {
      const confirmed = await this.deps.uow.read((tx) =>
        this.ports.evidence.confirmedInstances(tx, input.preferenceKey),
      );
      if (!confirmed.ok || confirmed.value < SENSOR_MIN_CONFIRMED_INSTANCES) {
        return err(
          appError('precondition_failed', 'origin does not match confirmed instance evidence'),
        );
      }
    }
    const id = this.deps.ids.next();
    const compiled = compileSensor({ id, version: 1, rules: input.rules });
    if (!compiled.ok) {
      return err(appError('validation_failed', compiled.error.message, compiled.error.details));
    }
    const row: CompiledSensorRow = Object.freeze({
      id,
      workspaceId: ctx.workspaceId,
      preferenceKey: input.preferenceKey,
      version: 1,
      status: 'candidate',
      sensor: compiled.value,
      replay: null,
      origin: input.origin,
      createdAt: this.deps.clock.now().toISOString(),
    });
    const stored = await this.deps.uow.run((tx) => this.ports.sensors.insert(tx, row));
    if (!stored.ok) {
      return err(stored.error);
    }
    return ok(row);
  }

  async replayAndActivate(
    ctx: UseCaseContext,
    sensorId: string,
  ): Promise<Result<CompiledSensorRow, AppError>> {
    const loaded = await this.deps.uow.read((tx) => this.ports.sensors.get(tx, sensorId));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null || row.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'sensor not found', { id: sensorId }));
    }
    if (row.status === 'retired' || row.status === 'active' || row.status === 'rejected') {
      return err(
        appError('precondition_failed', 'only a candidate sensor can be replayed', {
          status: row.status,
        }),
      );
    }
    const corpus = await this.ports.corpus.lastCleanMerged(ctx, { limit: SENSOR_REPLAY_PRS });
    if (!corpus.ok) {
      return err(corpus.error);
    }
    const prs = corpus.value.slice(0, SENSOR_REPLAY_PRS);
    if (prs.length < SENSOR_REPLAY_PRS) {
      return err(
        appError(
          'precondition_failed',
          'the replay corpus has too few clean merged pull requests',
          {
            reason: 'insufficient_replay_corpus',
            available: prs.length,
            required: SENSOR_REPLAY_PRS,
          },
        ),
      );
    }
    const replaying: CompiledSensorRow = Object.freeze({
      ...row,
      version: row.version + 1,
      status: 'replaying',
    });
    const markReplay = await this.deps.uow.run((tx) =>
      this.ports.sensors.update(tx, replaying, row.version),
    );
    if (!markReplay.ok) {
      return err(markReplay.error);
    }
    const engine = await this.ports.syntax.engine();
    if (!engine.ok) {
      return err(engine.error);
    }
    let falsePositives = 0;
    for (const pr of prs) {
      const hits = runSensors([row.sensor], pr.files, { syntax: engine.value });
      if (!hits.ok) {
        return err(hits.error);
      }
      if (hits.value.length > 0) {
        falsePositives += 1;
      }
    }
    const fpRate = falsePositives / prs.length;
    const next: CompiledSensorRow = Object.freeze({
      ...replaying,
      version: replaying.version + 1,
      status: fpRate > SENSOR_MAX_FP_RATE ? 'rejected' : 'active',
      replay: { prs: prs.length, falsePositives, fpRate },
    });
    const written = await this.deps.uow.run((tx) =>
      this.ports.sensors.update(tx, next, replaying.version),
    );
    if (!written.ok) {
      return err(written.error);
    }
    return ok(next);
  }

  async runForChange(
    ctx: UseCaseContext,
    input: { files: readonly ChangedFile[]; role: SensorRunRole },
  ): Promise<Result<{ hits: readonly SensorHit[]; bundleSha256: string }, AppError>> {
    const active = await this.deps.uow.read((tx) => this.ports.sensors.active(tx, ctx.workspaceId));
    if (!active.ok) {
      return err(active.error);
    }
    const rows = [...active.value].sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    );
    const bundleSha256 = sha256Hex(
      rows
        .map((row) => row.sensor.bundleSha256)
        .sort()
        .join('\n'),
    );
    if (rows.length === 0) {
      return ok({ hits: Object.freeze([]), bundleSha256 });
    }
    const engine = await this.ports.syntax.engine();
    if (!engine.ok) {
      return err(engine.error);
    }
    const hits = runSensors(
      rows.map((row) => row.sensor),
      input.files,
      { syntax: engine.value },
    );
    if (!hits.ok) {
      return err(hits.error);
    }
    return ok({ hits: hits.value, bundleSha256 });
  }

  async retire(ctx: UseCaseContext, sensorId: string): Promise<Result<void, AppError>> {
    const loaded = await this.deps.uow.read((tx) => this.ports.sensors.get(tx, sensorId));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null || row.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'sensor not found', { id: sensorId }));
    }
    if (row.status === 'replaying') {
      return err(appError('conflict', 'a sensor in replay cannot retire yet'));
    }
    const next: CompiledSensorRow = Object.freeze({
      ...row,
      version: row.version + 1,
      status: 'retired',
    });
    return await this.deps.uow.run((tx) => this.ports.sensors.update(tx, next, row.version));
  }
}
