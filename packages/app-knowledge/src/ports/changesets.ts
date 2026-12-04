// SPDX-License-Identifier: Apache-2.0
// Ports of the staged-changeset lifecycle: the changeset repository, the regression-gate probe
// runner and the inputs that choose the gate scope.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ProbeRunReport } from '@ambrosio/domain-knowledge';
import type { Iso8601, Result } from '@ambrosio/kernel';

export type ChangesetStatus = 'staged' | 'published' | 'blocked' | 'reverted' | 'abandoned';
export type GateVerdictName = 'pass' | 'quality_block' | 'safety_block';
export type ChangesetProposalOp =
  'ADD' | 'UPDATE' | 'DEPRECATE' | 'MERGE' | 'CORROBORATE' | 'SUPERSEDE' | 'CONTEST' | 'LINK';

export type ChangesetRow = {
  readonly id: string;
  readonly status: ChangesetStatus;
  readonly gateVerdict: GateVerdictName | null;
  readonly batchHash: string;
  readonly proposalIds: readonly string[];
  readonly watermark: number | null;
  readonly revertWatermark: number | null;
  readonly stagedBy: string;
  readonly stagedAt: Iso8601;
};

export type ChangesetRevisionRef = {
  readonly unitId: string;
  readonly revisionId: string;
  readonly rev: number;
  readonly parentRevisionId: string | null;
};

export type MirrorBacklogEntry = {
  readonly changesetId: string;
  readonly watermark: number;
  readonly kind: 'publish' | 'revert';
};

export interface ChangesetRepository {
  createStaged(
    tx: Tx,
    changeset: {
      readonly id: string;
      readonly batchHash: string;
      readonly proposalIds: readonly string[];
      readonly stagedAt: Iso8601;
      readonly stagedBy: string;
    },
  ): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<ChangesetRow | null>>;
  /**
   * Staged changesets with no verdict, or with verdict `pass` and not yet published, that hold no
   * live gate lease and whose last publish error is neither `support_withdrawn` nor
   * `base_revision_changed` (those wait for an owner abandon or a replacement; a changeset whose
   * parent moved cannot succeed on retry). Oldest `stagedAt` first, then id.
   */
  listPendingPublish(tx: Tx, limit: number): Promise<Result<readonly string[]>>;
  /** Compare-and-set on the lease token: extends the lease only while the caller still holds it. */
  renewGate(
    tx: Tx,
    id: string,
    input: { readonly token: string; readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<boolean>>;
  /** Compare-and-set from `staged` or `blocked` to `abandoned`; frees the changeset's units. */
  abandon(
    tx: Tx,
    id: string,
    input: { readonly at: Iso8601; readonly reason: string },
  ): Promise<Result<void>>;
  /** The subset of units that hold a revision in a `staged` changeset. */
  unitsWithStagedRevision(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly string[]>>;
  /** The operation of every proposal staged in the changeset. */
  proposalOps(tx: Tx, id: string): Promise<Result<readonly ChangesetProposalOp[]>>;
  /** Writes a fresh lease token and returns it when this caller now holds the lease. */
  claimGate(
    tx: Tx,
    id: string,
    input: { readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<{ readonly token: string } | null>>;
  /**
   * Revisions of the changeset, and revisions that restore it, that are not human-authored and
   * have no live (non-withdrawn, non-synthetic) evidence row.
   */
  revisionsWithoutLiveSupport(tx: Tx, id: string): Promise<Result<readonly string[]>>;
  /** Writes the last publish error; null clears it. */
  recordPublishError(tx: Tx, id: string, code: string | null): Promise<Result<void>>;
  /** Compare-and-set on status `staged` and on the lease token; a block verdict also sets `blocked`. */
  recordGate(
    tx: Tx,
    id: string,
    gate: {
      readonly token: string;
      readonly gateRunId: string;
      readonly verdict: GateVerdictName;
      readonly jevMinConf: number | null;
    },
  ): Promise<Result<void>>;
  /** Advisory lock on the fixed changeset key, held to commit. */
  lockPublishOrder(tx: Tx): Promise<Result<void>>;
  /** Compare-and-set on `from`; takes the next watermark. Call only after `lockPublishOrder`. */
  publish(
    tx: Tx,
    id: string,
    from: 'staged' | 'blocked',
    meta: {
      readonly at: Iso8601;
      readonly overrideReason?: string;
      readonly overrideApprovalId?: string;
    },
  ): Promise<Result<{ readonly watermark: number }>>;
  /** Compare-and-set on `published`; takes the next sequence value as the revert watermark. */
  markReverted(
    tx: Tx,
    id: string,
    at: Iso8601,
  ): Promise<Result<{ readonly revertWatermark: number }>>;
  /** Recomputes the effective classification of the units; nothing else. */
  syncUnitState(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
  latestVisibleRevisionId(tx: Tx, unitId: string): Promise<Result<string | null>>;
  /** Published changesets with a higher watermark that share a unit. */
  laterPublishedChangesetTouching(tx: Tx, id: string): Promise<Result<readonly string[]>>;
  revisionsOf(tx: Tx, id: string): Promise<Result<readonly ChangesetRevisionRef[]>>;
  /** Published and reverted changesets above the written watermark, in watermark order. */
  mirrorBacklog(
    tx: Tx,
    input: { readonly limit: number },
  ): Promise<Result<readonly MirrorBacklogEntry[]>>;
  /** Advances the mirror position after one entry was mirrored; never moves it backwards. */
  setWrittenWatermark(tx: Tx, watermark: number): Promise<Result<void>>;
  writtenWatermark(tx: Tx): Promise<Result<number>>;
  currentWatermark(tx: Tx): Promise<Result<number>>;
}

export type GateScope = 'static' | 'safety' | 'full';

export type ProbeRunInput = {
  readonly changesetId: string;
  readonly acceptanceFileVersion: number | null;
  readonly scope: GateScope;
  readonly repeats: 1 | 3;
  readonly profileId: string | null;
  readonly watermark: number;
  readonly warnings: readonly string[];
  readonly lease: {
    readonly leaseMs: number;
    readonly callTimeoutMs: number;
    renew(): Promise<Result<boolean>>;
  };
};

export type ProbeRunResult = {
  readonly status: 'completed';
  readonly runId: string;
  readonly report: ProbeRunReport;
  readonly judgeMinConfidence: number | null;
};

/**
 * Runs the gate probes on the eval pool. It opens its own connections and never receives a
 * transaction. `lease.renew` returning false means the lease was lost: the runner stops and
 * returns `unavailable` without a verdict.
 */
export interface ProbeRunner {
  run(ctx: UseCaseContext, input: ProbeRunInput): Promise<Result<ProbeRunResult>>;
}

export interface ModelProfileAvailability {
  check(): Promise<
    Result<{
      readonly usable: boolean;
      readonly allLocal: boolean;
      readonly profileId: string | null;
    }>
  >;
}

export interface AcceptanceFileSource {
  current(): Promise<Result<{ readonly version: number; readonly sha256: string } | null>>;
}
