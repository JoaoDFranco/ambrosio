// SPDX-License-Identifier: Apache-2.0
// Ports of the exact-accept transaction: the review-pool writer, the pool units of work and the
// proposal rejection path.

import type { Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import type { Classification } from '@ambrosio/domain-knowledge';
import type { Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

/**
 * The three connection pools of the server. `review.run` binds the review pool (accept, publish,
 * revert, abandon and gate bookkeeping), `read.run` the read pool (validator context and rebase
 * reads) and `app.run` the application pool (proposal inserts of submit, rebase and
 * saveEditedVersion).
 */
export interface PoolUnitsOfWork {
  readonly review: UnitOfWork;
  readonly read: UnitOfWork;
  readonly app: UnitOfWork;
}

/** The identity columns of a unit that decide how new content may share its row. */
export type UnitIdentity = {
  readonly classification: string;
  readonly flavour: string;
  readonly brainScope: string;
  readonly liftTier: string | null;
  readonly t3Meta: unknown;
  readonly locked: boolean;
  readonly orgRole: string | null;
};

/** A unit row locked for update together with the state visible at the current watermark. */
export type AcceptLockedUnit = {
  readonly unitId: string;
  readonly key: string;
  readonly visibleRevisionId: string | null;
  readonly visibleRev: number;
  readonly visibleUnitStatus: 'accepted' | 'deprecated' | 'superseded' | null;
  readonly maxRev: number;
  readonly hasStagedRevision: boolean;
  readonly identity: UnitIdentity;
};

export type SourceFact = {
  readonly sourceId: string;
  readonly sourceKey: string;
  readonly hasDeletedEvent: boolean;
  readonly hasCorrectedEvent: boolean;
};

export interface ReviewWritePort {
  lockUnitForUpdate(tx: Tx, unitId: string): Promise<Result<AcceptLockedUnit | null>>;
  /**
   * Locks the unit that holds `key`, or returns null when the key is free. A unit with no visible
   * revision (an earlier ADD that was blocked and never published) is reused only when its stored
   * identity equals `expected`; otherwise the call returns `conflict` with the reason
   * `unit_identity_differs`, so new content never inherits a lower classification.
   */
  lockUnitByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    expected: UnitIdentity,
  ): Promise<Result<AcceptLockedUnit | null>>;
  sourceFacts(tx: Tx, sourceIds: readonly string[]): Promise<Result<readonly SourceFact[]>>;
  /** Live ground-truth value of the evidence source named by `locator`; null when it is gone. */
  currentGroundTruthSha(tx: Tx, locator: string): Promise<Result<string | null>>;
  raiseUnitClassification(
    tx: Tx,
    unitId: string,
    classification: Classification,
  ): Promise<Result<void>>;
  /** Takes shared source locks in ascending id order so a withdrawal never interleaves a copy. */
  lockSourcesShared(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>>;
}

/** One bound proposal inside the hashed payload of a `knowledge.accept` approval. */
export type ApprovalEntry = {
  readonly proposalId: string;
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha?: string;
};

/** The deterministic checks of the validated pipeline, run again inside the accept transaction. */
export interface ProposalDeterministicCheck {
  check(tx: Tx, proposal: ProposalV2): Promise<Result<void>>;
}

/** Rejects an open proposal on the review pool; the caller appends the decision event. */
export interface ProposalRejector {
  reject(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly reason: string },
  ): Promise<Result<void>>;
}
