// SPDX-License-Identifier: Apache-2.0
// Deterministic in-process coding harnesses for the offline dev mode. A harness never receives a
// model credential: a turn whose environment carries anything shaped like an API key, token or
// secret is refused before it starts. The one exception is the run-scoped token Ambrosio itself
// issues for its own tool endpoint, which is not a model credential.

import {
  RUN_TOKEN_ENV_NAME,
  type HarnessAdapterPort,
  type HarnessSpawnContext,
  type HarnessTurnHandle,
} from '@ambrosio/app-work';
import { appError, err, ok, sha256Hex, toIso, type Clock, type Result } from '@ambrosio/kernel';
import {
  HARNESS_KINDS,
  type HarnessArtifactBundle,
  type HarnessKind,
  type HarnessMount,
  type HarnessProbeResult,
  type HarnessTurnOutcome,
  type HarnessTurnRequest,
  type RunEvent,
  type RunStepSpec,
} from '@ambrosio/schemas';

const SECRET_SHAPED_NAME = /API_KEY|TOKEN|SECRET/i;

export type RecordedTurn = {
  readonly harness: HarnessKind;
  readonly runId: string;
  readonly stepId: string;
};

class FakeTurnHandle implements HarnessTurnHandle {
  readonly turnId: string;
  private readonly emitted: readonly RunEvent[];
  private cancelled = false;

  constructor(turnId: string, emitted: readonly RunEvent[]) {
    this.turnId = turnId;
    this.emitted = emitted;
  }

  async *events(): AsyncIterable<RunEvent> {
    for (const event of this.emitted) {
      await Promise.resolve();
      yield event;
    }
  }

  result(): Promise<Result<HarnessTurnOutcome>> {
    return Promise.resolve(
      ok({
        status: this.cancelled ? 'cancelled' : 'succeeded',
        exitCode: this.cancelled ? 130 : 0,
        artifacts: [],
        cageViolations: [],
      }),
    );
  }

  cancel(reason: string): Promise<Result<void>> {
    void reason;
    this.cancelled = true;
    return Promise.resolve(ok(undefined));
  }
}

export class FakeHarness implements HarnessAdapterPort {
  private readonly kind: HarnessKind;
  private readonly clock: Clock;
  private readonly turns: RecordedTurn[];

  constructor(kind: HarnessKind, clock: Clock, turns: RecordedTurn[]) {
    this.kind = kind;
    this.clock = clock;
    this.turns = turns;
  }

  probe(): Promise<Result<readonly HarnessProbeResult[]>> {
    return Promise.resolve(
      ok([
        {
          kind: this.kind,
          binaryFound: true,
          version: '1.0.0',
          versionCompatible: true,
          authReady: true,
          checkedAt: toIso(this.clock.now()),
        },
      ]),
    );
  }

  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>> {
    void input;
    return Promise.resolve(ok({ artifacts: [], bundleSha256: `sha256:${sha256Hex('')}` }));
  }

  mount(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly harness: HarnessKind;
    readonly runDir: string;
    readonly bundle: HarnessArtifactBundle;
    readonly contextPackPath: string;
    readonly readOnlyShadowPaths: readonly string[];
  }): Promise<Result<HarnessMount>> {
    return Promise.resolve(
      ok({
        runId: input.runId,
        stepId: input.stepId,
        mountRelativeDir: `mounts/${input.stepId}`,
        readOnlyMounts: [],
      }),
    );
  }

  startTurn(
    request: HarnessTurnRequest,
    spec: RunStepSpec,
    spawn: HarnessSpawnContext,
  ): Promise<Result<HarnessTurnHandle>> {
    void spec;
    const credentialNames = [...Object.keys(spawn.env), ...spawn.allowedSecretKeys].filter(
      (name) => name !== RUN_TOKEN_ENV_NAME && SECRET_SHAPED_NAME.test(name),
    );
    if (credentialNames.length > 0) {
      return Promise.resolve(
        err(
          appError('forbidden', 'A harness never receives a model credential', {
            names: credentialNames,
          }),
        ),
      );
    }
    this.turns.push({ harness: this.kind, runId: request.runId, stepId: request.stepId });
    const at = toIso(this.clock.now());
    const events: readonly RunEvent[] = [
      { type: 'started', at, seq: 0 },
      { type: 'assistant_delta', delta: 'Dev harness turn completed.', at, seq: 1 },
      { type: 'completed', at, seq: 2 },
    ];
    return Promise.resolve(
      ok(new FakeTurnHandle(`${request.runId}:${request.stepId}:${this.turns.length}`, events)),
    );
  }
}

export class FakeHarnesses {
  readonly turns: RecordedTurn[] = [];
  readonly adapters: ReadonlyMap<HarnessKind, HarnessAdapterPort>;

  constructor(clock: Clock) {
    const adapters = new Map<HarnessKind, HarnessAdapterPort>();
    for (const kind of HARNESS_KINDS) {
      adapters.set(kind, new FakeHarness(kind, clock, this.turns));
    }
    this.adapters = adapters;
  }
}
