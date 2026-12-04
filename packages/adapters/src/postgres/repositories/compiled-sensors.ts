// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL compiled sensor repository on the review pool (reads work on any runtime pool). A
 * sensor is deterministic data: its DSL text is stored as given and never evaluated here. A
 * sensor can be stored and activated only when its replay false-positive rate is at most two
 * percent, and the writer pre-flight and the reviewer cockpit read the same active bundle through
 * {@link PgCompiledSensorRepository.listActive}.
 *
 * The table keeps three states (staged, active, retired). The port's `candidate` and `replaying`
 * both persist as staged and read back as `candidate`; `rejected` persists as retired.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { CompiledSensorRepository, CompiledSensorRow } from '@ambrosio/app-reviews';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import type { Insertable, Selectable } from 'kysely';

import type { BrainCompiledSensorTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  throwFailure,
  type ConstraintRule,
} from './repository-support.js';

/** Highest replay false-positive rate a stored sensor may have. */
export const MAX_REPLAY_FP_RATE = 0.02;

type StoredStatus = Selectable<BrainCompiledSensorTable>['status'];

const REPLAY_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'compiled_sensor_replay_fp_rate_check',
    code: 'precondition_failed',
    message: 'replay false-positive rate is above two percent',
  },
];

const SensorEnvelopeSchema = Type.Object(
  { sensor: Type.Unknown(), falsePositives: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

/** Replay evidence recorded for a staged sensor. */
export type SensorReplayRecord = {
  readonly fpRate: number;
  readonly prCount: number;
  readonly replayedAt: Iso8601;
};

/** Where the active bundle is read from. */
export type SensorScope = {
  readonly workspaceId: string;
};

function storedStatusOf(status: CompiledSensorRow['status']): StoredStatus {
  switch (status) {
    case 'candidate':
    case 'replaying':
      return 'staged';
    case 'active':
      return 'active';
    case 'rejected':
    case 'retired':
      return 'retired';
    default:
      return unknownStatus(status);
  }
}

function unknownStatus(status: never): never {
  throw new Error(`unknown sensor status ${String(status)}`);
}

function portStatusOf(status: StoredStatus): CompiledSensorRow['status'] {
  switch (status) {
    case 'staged':
      return 'candidate';
    case 'active':
      return 'active';
    case 'retired':
      return 'retired';
    default:
      return unknownStatus(status);
  }
}

function sensorOf(row: Selectable<BrainCompiledSensorTable>): CompiledSensorRow {
  const decoded = decodeStored(SensorEnvelopeSchema, row.sensor, 'compiled sensor');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  const fpRate = Number(row.replay_fp_rate);
  const unreplayed = row.replay_pr_count === 0;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    preferenceKey: row.preference_key,
    version: row.version,
    status: portStatusOf(row.status),
    sensor: decoded.value.sensor as CompiledSensorRow['sensor'],
    replay: unreplayed
      ? null
      : { prs: row.replay_pr_count, falsePositives: decoded.value.falsePositives, fpRate },
    origin: row.origin,
    createdAt: isoOf(row.created_at),
  };
}

function guarded<T>(read: () => T): Result<T> {
  try {
    return ok(read());
  } catch (error) {
    return errOf(error);
  }
}

function replayAllowed(fpRate: number): boolean {
  return Number.isFinite(fpRate) && fpRate >= 0 && fpRate <= MAX_REPLAY_FP_RATE;
}

const BUNDLE_HASH = /^[0-9a-f]{64}$/;

function needsReplay(): Result<never> {
  return err(
    appError('precondition_failed', 'an active sensor needs a replay within the limit', {
      maxFpRate: MAX_REPLAY_FP_RATE,
    }),
  );
}

function replayedWithinLimit(replay: CompiledSensorRow['replay']): boolean {
  return replay !== null && replay.prs > 0 && replayAllowed(replay.fpRate);
}

/** Stored statuses a sensor may move from when it moves to the given status. */
function sourceStatuses(target: StoredStatus): readonly StoredStatus[] {
  switch (target) {
    case 'staged':
      return ['staged'];
    case 'active':
      return ['staged'];
    case 'retired':
      return ['staged', 'active', 'retired'];
    default:
      return unknownStatus(target);
  }
}

function tooHigh(): Result<never> {
  return err(
    appError('precondition_failed', 'replay false-positive rate is above two percent', {
      maxFpRate: MAX_REPLAY_FP_RATE,
    }),
  );
}

/** Kysely implementation of {@link CompiledSensorRepository}; writes need the review pool. */
export class PgCompiledSensorRepository implements CompiledSensorRepository {
  /** Stores a sensor, normally staged. A replay rate above two percent is refused. */
  async insert(tx: Tx, row: CompiledSensorRow): Promise<Result<void>> {
    const replay = row.replay;
    if (replay !== null && !replayAllowed(replay.fpRate)) {
      return tooHigh();
    }
    const bundleSha256: unknown = (row.sensor as { readonly bundleSha256?: unknown }).bundleSha256;
    if (typeof bundleSha256 !== 'string' || !BUNDLE_HASH.test(bundleSha256)) {
      return err(appError('validation_failed', 'sensor bundle hash must be 64 lowercase hex'));
    }
    const status = storedStatusOf(row.status);
    if (status === 'active' && !replayedWithinLimit(replay)) {
      return needsReplay();
    }
    const envelope = jsonbOf<BrainCompiledSensorTable['sensor']>({
      sensor: row.sensor,
      falsePositives: replay === null ? 0 : replay.falsePositives,
    });
    if (!envelope.ok) {
      return err(envelope.error);
    }
    const now = new Date();
    const values: Insertable<BrainCompiledSensorTable> = {
      id: row.id,
      workspace_id: row.workspaceId,
      preference_key: row.preferenceKey,
      version: row.version,
      origin: row.origin,
      status,
      sensor: envelope.value,
      bundle_sha256: bundleSha256,
      replay_pr_count: replay === null ? 0 : replay.prs,
      replay_fp_rate: replay === null ? 0 : replay.fpRate,
      ...(replay === null ? {} : { replayed_at: now }),
      created_at: row.createdAt,
      activated_at: status === 'active' ? now : null,
      retired_at: status === 'retired' ? now : null,
    };
    try {
      const inserted = await txOf(tx)
        .insertInto('brain.compiled_sensor')
        .values(values)
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst();
      return inserted === undefined
        ? err(appError('conflict', 'a sensor with this id or version already exists'))
        : ok(undefined);
    } catch (error) {
      return errOf(error, REPLAY_RULES);
    }
  }

  /**
   * Updates status and replay evidence of the sensor version the caller read. The version is
   * identity and cannot change; a different stored version is a `conflict`.
   */
  async update(tx: Tx, row: CompiledSensorRow, expectedVersion: number): Promise<Result<void>> {
    if (row.version !== expectedVersion) {
      return err(appError('validation_failed', 'a sensor version cannot change'));
    }
    const replay = row.replay;
    if (replay !== null && !replayAllowed(replay.fpRate)) {
      return tooHigh();
    }
    const status = storedStatusOf(row.status);
    if (status === 'active' && !replayedWithinLimit(replay)) {
      return needsReplay();
    }
    const now = new Date();
    try {
      const trx = txOf(tx);
      const updated = await trx
        .updateTable('brain.compiled_sensor')
        .set({
          status,
          ...(replay === null
            ? {}
            : {
                replay_pr_count: replay.prs,
                replay_fp_rate: replay.fpRate,
                replayed_at: now,
              }),
          ...(status === 'active' ? { activated_at: now } : {}),
          ...(status === 'retired' ? { retired_at: now } : {}),
        })
        .where('id', '=', row.id)
        .where('version', '=', expectedVersion)
        .where('status', 'in', [...sourceStatuses(status)])
        .returning('id')
        .executeTakeFirst();
      if (updated !== undefined) {
        return ok(undefined);
      }
      return err(await this.missOrConflict(tx, row.id));
    } catch (error) {
      return errOf(error, REPLAY_RULES);
    }
  }

  /** The active bundle of one workspace, in preference and version order. */
  async active(tx: Tx, workspaceId: string): Promise<Result<readonly CompiledSensorRow[]>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('brain.compiled_sensor')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('status', '=', 'active')
        .orderBy('preference_key', 'asc')
        .orderBy('version', 'asc')
        .execute();
      return guarded(() => rows.map(sensorOf));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<CompiledSensorRow | null>> {
    try {
      const row = await txOf(tx)
        .selectFrom('brain.compiled_sensor')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : sensorOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Stores a sensor that has not been activated. */
  async stage(tx: Tx, sensor: CompiledSensorRow): Promise<Result<void>> {
    if (sensor.status !== 'candidate' && sensor.status !== 'replaying') {
      return err(appError('validation_failed', 'only a candidate sensor can be staged'));
    }
    return this.insert(tx, sensor);
  }

  /** Records replay evidence on a staged sensor. A rate above two percent is refused. */
  async recordReplay(tx: Tx, id: string, replay: SensorReplayRecord): Promise<Result<void>> {
    if (!replayAllowed(replay.fpRate)) {
      return tooHigh();
    }
    if (!Number.isInteger(replay.prCount) || replay.prCount < 0) {
      return err(appError('validation_failed', 'replay pull request count must be a count'));
    }
    try {
      const trx = txOf(tx);
      const updated = await trx
        .updateTable('brain.compiled_sensor')
        .set({
          replay_pr_count: replay.prCount,
          replay_fp_rate: replay.fpRate,
          replayed_at: replay.replayedAt,
        })
        .where('id', '=', id)
        .where('status', '=', 'staged')
        .returning('id')
        .executeTakeFirst();
      if (updated !== undefined) {
        return ok(undefined);
      }
      return err(await this.missOrConflict(tx, id));
    } catch (error) {
      return errOf(error, REPLAY_RULES);
    }
  }

  /** Activates a staged sensor that has been replayed within the false-positive limit. */
  async activate(tx: Tx, id: string): Promise<Result<void>> {
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('brain.compiled_sensor')
        .select(['status', 'replay_pr_count', 'replay_fp_rate'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'sensor not found'));
      }
      if (current.status !== 'staged') {
        return err(appError('conflict', `a ${current.status} sensor cannot be activated`));
      }
      if (current.replay_pr_count === 0) {
        return err(appError('precondition_failed', 'a sensor needs a replay before activation'));
      }
      if (!replayAllowed(Number(current.replay_fp_rate))) {
        return tooHigh();
      }
      await trx
        .updateTable('brain.compiled_sensor')
        .set({ status: 'active', activated_at: new Date() })
        .where('id', '=', id)
        .where('status', '=', 'staged')
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error, REPLAY_RULES);
    }
  }

  /** Retires a sensor; retiring an already retired sensor succeeds. */
  async retire(tx: Tx, id: string): Promise<Result<void>> {
    try {
      const trx = txOf(tx);
      await trx
        .updateTable('brain.compiled_sensor')
        .set({ status: 'retired', retired_at: new Date() })
        .where('id', '=', id)
        .where('status', '<>', 'retired')
        .execute();
      const current = await trx
        .selectFrom('brain.compiled_sensor')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      return current === undefined ? err(appError('not_found', 'sensor not found')) : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /** The bundle the writer pre-flight and the reviewer cockpit both read. */
  async listActive(tx: Tx, scope: SensorScope): Promise<Result<readonly CompiledSensorRow[]>> {
    return this.active(tx, scope.workspaceId);
  }

  private async missOrConflict(tx: Tx, id: string) {
    const existing = await txOf(tx)
      .selectFrom('brain.compiled_sensor')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    return existing === undefined
      ? appError('not_found', 'sensor not found')
      : appError('conflict', 'sensor changed since it was read');
  }
}
