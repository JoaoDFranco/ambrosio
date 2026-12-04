// SPDX-License-Identifier: Apache-2.0
// Consumer-owned port to every coding harness: readiness probing, artifact import, run mounts and turns.

import type { Result } from '@ambrosio/kernel';
import type {
  HarnessArtifactBundle,
  HarnessKind,
  HarnessMount,
  HarnessProbeResult,
  HarnessTurnOutcome,
  HarnessTurnRequest,
  RunEvent,
  RunStepSpec,
} from '@ambrosio/schemas';

/**
 * Child-process context for one turn. It lives in memory only: it is never persisted, logged,
 * put in an event or sent in a request.
 */
export type HarnessSpawnContext = {
  readonly runDir: string;
  readonly mountRoot: string;
  readonly toolPolicyPath: string;
  readonly hooksPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly allowedSecretKeys: readonly string[];
};

export interface HarnessTurnHandle {
  readonly turnId: string;
  events(): AsyncIterable<RunEvent>;
  result(): Promise<Result<HarnessTurnOutcome>>;
  cancel(reason: string): Promise<Result<void>>;
}

export interface HarnessAdapterPort {
  /** Reports readiness as booleans only. */
  probe(): Promise<Result<readonly HarnessProbeResult[]>>;
  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>>;
  mount(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly harness: HarnessKind;
    readonly runDir: string;
    readonly bundle: HarnessArtifactBundle;
    readonly contextPackPath: string;
    readonly readOnlyShadowPaths: readonly string[];
  }): Promise<Result<HarnessMount>>;
  /** Fails with `precondition_failed` and `{ reason: 'harness_not_ready' }` when auth is not ready. */
  startTurn(
    request: HarnessTurnRequest,
    spec: RunStepSpec,
    spawn: HarnessSpawnContext,
  ): Promise<Result<HarnessTurnHandle>>;
}
