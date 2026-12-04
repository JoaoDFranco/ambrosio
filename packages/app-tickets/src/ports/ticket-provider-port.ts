// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for the ticket provider and the persistence the ticket services need.
// Adapters implement these; core code never names a concrete provider.

import type { ApprovalReceipt, Tx } from '@ambrosio/app-kit';
import type { BoardFilterCondition, DriftStatus, IssueProjection } from '@ambrosio/domain-tickets';
import type { SpecVersion } from '@ambrosio/domain-tickets';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketBoardSummary,
  TicketComment,
  TicketDraft,
  TicketFieldMap,
  TicketIssue,
  TicketIteration,
  TicketOperation,
  TicketOperationStatusValue,
  TicketPatch,
  TicketTransition,
} from '@ambrosio/schemas';

export type TicketSearchPage = {
  readonly issues: readonly TicketIssue[];
  readonly nextCursor: string | null;
  readonly truncated: boolean;
};

export type TicketCommentPage = {
  readonly comments: readonly TicketComment[];
  readonly nextCursor: string | null;
};

/** Proof that a write was approved, plus the identity that makes a retried write idempotent. */
export type TicketWriteContext = {
  readonly receipt: ApprovalReceipt;
  readonly idempotencyKey: string;
  readonly operationId: string;
};

/**
 * Eight-method provider contract. Write methods return `unknown_outcome` when a request may have
 * been sent without an observed response, `unsupported_in_none_mode` for the `none` provider and
 * `toggle_off` before any network call when ticket writes are disabled.
 */
export interface TicketProviderPort {
  readonly provider: string;
  getIssue(key: string): Promise<Result<TicketIssue | null>>;
  searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>>;
  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>>;
  listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>>;
  createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>>;
  updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>>;
  transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>>;
  postComment(key: string, bodyMd: string, write: TicketWriteContext): Promise<Result<TicketComment>>;
}

/** Read-only board capability; providers without boards answer `unsupported`. */
export interface TicketBoardLookupPort {
  listBoards(container: string): Promise<Result<readonly TicketBoardSummary[]>>;
  /** `not_found` and `forbidden` failures carry the provider status in `details.status`. */
  getBoard(boardId: string): Promise<Result<TicketBoardSummary>>;
  boardFilter(boardId: string): Promise<
    Result<{
      readonly kind: TicketBoardSummary['kind'];
      readonly conditions: readonly BoardFilterCondition[];
    }>
  >;
  /** Active and future iterations only. */
  listIterations(boardId: string): Promise<Result<readonly TicketIteration[]>>;
}

export interface TicketFieldMapPort {
  fieldMap(container: string, kind: string): Promise<Result<TicketFieldMap>>;
}

export type NewTicketOperation = Omit<
  TicketOperation,
  'status' | 'attempts' | 'executedAt' | 'approvalId'
>;

export type TicketOperationOutcome = {
  readonly status: Extract<TicketOperationStatusValue, 'succeeded' | 'failed' | 'unknown'>;
  readonly response: unknown;
  readonly targetKey: string | null;
  readonly executedAt: Iso8601 | null;
};

export interface TicketOperationRepository {
  /** Fails with `conflict` when the idempotency key already exists. */
  insertPending(tx: Tx, row: NewTicketOperation): Promise<Result<TicketOperation>>;
  /** Moves a row to `in_flight`, binds the approval and counts the attempt. */
  markInFlight(tx: Tx, id: string, approvalId: string): Promise<Result<void>>;
  markOutcome(tx: Tx, id: string, outcome: TicketOperationOutcome): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<TicketOperation | null>>;
  listByPlan(tx: Tx, planId: string): Promise<Result<readonly TicketOperation[]>>;
  findByIdempotencyKey(tx: Tx, key: string): Promise<Result<TicketOperation | null>>;
}

export type TicketLink = {
  readonly draftId: string;
  readonly provider: string;
  readonly externalKey: string;
  readonly specVersion: number;
  readonly confirmedSpecVersion: number;
  readonly lastSyncedAt: Iso8601;
  readonly driftStatus: DriftStatus;
  readonly projection: IssueProjection;
};

export interface TicketLinkRepository {
  save(tx: Tx, link: TicketLink): Promise<Result<void>>;
  getByKey(tx: Tx, provider: string, externalKey: string): Promise<Result<TicketLink | null>>;
  getByDraft(tx: Tx, draftId: string): Promise<Result<TicketLink | null>>;
}

export interface TicketSpecVersionRepository {
  latest(tx: Tx, draftId: string): Promise<Result<SpecVersion | null>>;
  append(tx: Tx, draftId: string, version: SpecVersion): Promise<Result<void>>;
}

/** Receives the personal-pack proposal for a board chosen as the default; nothing else writes packs. */
export interface BoardDefaultSink {
  propose(boardId: string, container: string): Promise<Result<void>>;
}
