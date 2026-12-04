// SPDX-License-Identifier: Apache-2.0
// Ports of the contest lifecycle. The contest id is the pending-contest row id; the re-check
// queue is the Dream dirty set. Every method runs on a review-pool transaction.

import type { ApprovalGate, Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

import type { ContestDecision, ContestResolution } from '../contest-resolution';
import type { ValidatedProposalPipeline } from '../validated-proposal-pipeline';
import type { ProposalRejector } from './accept';
import type { ProposalRepository, UnitRepository } from './knowledge';
import type { DreamDirtySet, UnitStatePort } from './source-events';

/**
 * One sighting of a challenger. `assertionHash` is the hash of the incumbent unit id, the
 * normalised challenger statement and its scope; challengers with the same hash share one row.
 */
export type ContestObservation = {
  readonly originKey: string;
  readonly observedDay: string;
  readonly baseSha: string | null;
  readonly synthetic: boolean;
  readonly proposalId: string;
  readonly assertionHash: string;
};

export type ContestStatus = 'pending' | 'open' | 'rejected' | 'resolved';

export type PendingContestRow = {
  readonly id: string;
  readonly unitId: string;
  readonly challengerProposalId: string;
  readonly assertionHash: string;
  readonly status: ContestStatus;
  readonly observations: readonly ContestObservation[];
  readonly openedAt: Iso8601 | null;
  readonly lastRecheckAt: Iso8601 | null;
  readonly resolutionChangesetId: string | null;
};

export type RecordObservationResult =
  | { readonly row: PendingContestRow; readonly merged: boolean }
  | { readonly conflict: 'contest_already_open'; readonly rowId: string };

export interface PendingContestRepository {
  /**
   * Inserts the row when the unit has no pending or open one. When it has one with the same
   * assertion hash the observation is appended unless its origin, day and base SHA are already
   * present; another assertion hash returns the conflict and writes nothing.
   */
  recordObservation(
    tx: Tx,
    input: {
      readonly unitId: string;
      readonly challengerProposalId: string;
      readonly observation: ContestObservation;
    },
  ): Promise<Result<RecordObservationResult>>;
  get(tx: Tx, id: string): Promise<Result<PendingContestRow | null>>;
  /** Compare-and-set from `pending` to `open` or `rejected`, or from `open` to `resolved`. */
  setStatus(
    tx: Tx,
    id: string,
    status: 'open' | 'rejected' | 'resolved',
    at: Iso8601,
  ): Promise<Result<void>>;
  /** Locks a row that is `open`; null for any other status. */
  lockForResolve(
    tx: Tx,
    id: string,
  ): Promise<
    Result<{
      readonly id: string;
      readonly unitId: string;
      readonly challengerProposalIds: readonly string[];
    } | null>
  >;
  setResolution(tx: Tx, id: string, changesetId: string | null): Promise<Result<void>>;
  /** Open rows whose resolution changeset is the given one. */
  resolvedBy(
    tx: Tx,
    changesetId: string,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>>;
  markRechecked(tx: Tx, id: string, at: Iso8601): Promise<Result<void>>;
  /** Pending rows whose last re-check (or creation) is older than the cutoff, oldest first. */
  listStalePending(
    tx: Tx,
    olderThan: Iso8601,
    limit: number,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>>;
  /**
   * Open `CONTEST` proposals that no observation of any row names. Every field comes from the
   * proposal's `payload.contest`, which ingestion writes when it stages the proposal.
   */
  listOwed(
    tx: Tx,
    limit: number,
  ): Promise<
    Result<
      readonly {
        readonly proposalId: string;
        readonly incumbentUnitId: string;
        readonly observation: ContestObservation;
      }[]
    >
  >;
}

/** The accept step a contest resolution runs inside its own transaction. */
export interface ContestAcceptPort {
  acceptInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly target: { readonly kind: 'proposal'; readonly proposal: ProposalV2 };
      readonly approvalId: string;
      readonly resolution: ContestResolution;
    },
  ): Promise<Result<{ readonly changesetId: string | null }>>;
}

export type ContestResolutionChoice = ContestDecision | 'reject';

export type ContestPorts = {
  /** The review-pool unit of work. */
  readonly uow: UnitOfWork;
  readonly pending: PendingContestRepository;
  readonly units: UnitStatePort;
  readonly dirty: DreamDirtySet;
  readonly accept: ContestAcceptPort;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerived'>;
  readonly proposals: Pick<ProposalRepository, 'get' | 'listByPayloadKey'>;
  readonly rejector: ProposalRejector;
  readonly approvals: ApprovalGate;
  /** Reads the incumbent's key and visible revision. */
  readonly unitReader: Pick<UnitRepository, 'getById' | 'listRevisions'>;
};
