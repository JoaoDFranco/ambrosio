// SPDX-License-Identifier: Apache-2.0
// GitHub read/write port and PR persistence for the reviews sync engine.

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type { Tx } from '@ambrosio/app-kit';
import type { DeploymentSignal, PrBranchSnapshot } from '@ambrosio/domain-reviews';
import type { AppError, Result } from '@ambrosio/kernel';
import type {
  PostedReviewPayload,
  PrCiState,
  PrDependencyKind,
  PrDependencySource,
  PrDependencyStatus,
  PrSnapshot,
} from '@ambrosio/schemas';

/** Default chosen: poll backoff after GitHub rate limits or transient failures. */
export const SYNC_BACKOFF_SECONDS = 15 * 60;

/** Stable marker token for idempotent blocker issue comments. */
export const BLOCKER_COMMENT_MARKER = 'ambrosio:blocker-v1';

export const TRACK_REASONS = [
  'mine',
  'agent',
  'review_requested',
  'watching',
  'manual',
  'colleague_review',
] as const;

export type TrackReason = (typeof TRACK_REASONS)[number];

export type PrRef = {
  readonly repo: string;
  readonly number: number;
};

export function prRefKey(ref: PrRef): string {
  return `${ref.repo}#${ref.number}`;
}

export function parsePrRef(ref: string): PrRef | null {
  const match = /^([^/\s]+)\/([^#\s]+)#([1-9][0-9]*)$/.exec(ref.trim());
  if (match === null) {
    return null;
  }
  const repo = `${match[1]}/${match[2]}`;
  const number = Number.parseInt(match[3] ?? '', 10);
  if (!Number.isFinite(number)) {
    return null;
  }
  return { repo, number };
}

export type StoredPrReview = {
  readonly githubReviewId: number;
  readonly state: string | null;
  readonly body: string | null;
  readonly commitId: string | null;
  readonly submittedAt: string | null;
};

export type StoredPrThread = {
  readonly threadId: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly resolved: boolean;
  readonly outdated: boolean;
  readonly comments: readonly unknown[];
};

export type StoredPrCheck = {
  readonly sha: string;
  readonly name: string;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly required: boolean;
  readonly url: string | null;
};

export type StoredPr = {
  readonly id: string;
  readonly repo: string;
  readonly number: number;
  readonly trackReason: TrackReason | null;
  readonly isTracked: boolean;
  readonly etag: string | null;
  readonly nextPollAt: Date | null;
  readonly syncedAt: Date;
  readonly snapshot: PrSnapshot | null;
  readonly headSha: string | null;
  readonly baseRef: string | null;
  readonly headRef: string | null;
  readonly mergedAt: Date | null;
  readonly closedAt: Date | null;
  readonly body: string | null;
  readonly ciState: PrCiState | null;
  readonly unresolvedThreads: number;
};

export type StoredPrDependency = {
  readonly id: string;
  readonly fromPrId: string;
  readonly toPrId: string | null;
  readonly toRef: string | null;
  readonly gate: string | null;
  readonly kind: PrDependencyKind;
  readonly environment: string | null;
  readonly source: PrDependencySource;
  readonly status: PrDependencyStatus;
};

export type StoredPrEvent = {
  readonly id: string;
  readonly prId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly at: Date;
};

export type GithubPrSnapshotData = {
  readonly snapshot: PrSnapshot;
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly body: string;
  readonly etag: string;
  readonly reviews: readonly StoredPrReview[];
  readonly threads: readonly StoredPrThread[];
  readonly checks: readonly StoredPrCheck[];
  readonly labels: readonly string[];
  readonly deploymentSignals: readonly DeploymentSignal[];
};

export type SnapshotBatchRequest = {
  readonly number: number;
  readonly etag: string | null;
};

export type SnapshotBatchEntry =
  | { readonly kind: 'modified'; readonly number: number; readonly data: GithubPrSnapshotData }
  | { readonly kind: 'not_modified'; readonly number: number };

export type OpenPrListEntry = {
  readonly repo: string;
  readonly number: number;
};

export type IssueCommentLookup = {
  readonly id: number;
  readonly body: string;
};

export type PersistSyncDependency = StoredPrDependency | Omit<StoredPrDependency, 'id'>;

export type StoredBlockerCommentUnknown = {
  readonly prId: string;
  readonly payloadHash: string;
  readonly approvalId: string;
  readonly recordedAt: Date;
};

export type PersistSyncInput = {
  readonly prId: string;
  readonly snapshot: PrSnapshot;
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly mergedAt: Date | null;
  readonly closedAt: Date | null;
  readonly body: string;
  readonly etag: string;
  readonly syncedAt: Date;
  readonly nextPollAt: Date | null;
  readonly isTracked: boolean;
  readonly ciState: PrCiState;
  readonly unresolvedThreads: number;
  readonly reviews: readonly StoredPrReview[];
  readonly threads: readonly StoredPrThread[];
  readonly checks: readonly StoredPrCheck[];
  readonly events: readonly Omit<StoredPrEvent, 'id'>[];
  readonly dependencies: readonly PersistSyncDependency[];
};

export type PollDueFailure = {
  readonly repo: string;
  readonly number?: number;
  readonly error: AppError;
};

export type PollDueResult = {
  readonly synced: number;
  readonly failures: readonly PollDueFailure[];
};

export interface GitHubPort {
  fetchSnapshotBatch(
    repo: string,
    requests: readonly SnapshotBatchRequest[],
  ): Promise<Result<readonly SnapshotBatchEntry[]>>;

  fetchPr(repo: string, number: number): Promise<Result<GithubPrSnapshotData>>;

  listOpenPrs(repo: string): Promise<Result<readonly OpenPrListEntry[]>>;

  findIssueCommentByMarker(ref: PrRef, marker: string): Promise<Result<IssueCommentLookup | null>>;

  postIssueComment(
    ref: PrRef,
    body: string,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly commentId: number }>>;

  addLabel(ref: PrRef, label: string, receipt: ApprovalReceipt): Promise<Result<void>>;

  createCommentReview(
    ref: PrRef,
    payload: PostedReviewPayload,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly reviewId: number }>>;
}

export interface PrRepository {
  findById(tx: Tx, id: string): Promise<StoredPr | null>;

  findByRepoNumber(tx: Tx, repo: string, number: number): Promise<StoredPr | null>;

  listDueForPoll(tx: Tx, now: Date): Promise<readonly StoredPr[]>;

  listTracked(tx: Tx): Promise<readonly StoredPr[]>;

  listBranchSnapshots(tx: Tx): Promise<readonly PrBranchSnapshot[]>;

  track(
    tx: Tx,
    input: {
      readonly repo: string;
      readonly number: number;
      readonly reason: TrackReason;
      readonly syncedAt: Date;
      readonly nextPollAt: Date | null;
    },
  ): Promise<StoredPr>;

  updatePollOnly(
    tx: Tx,
    prId: string,
    input: {
      readonly syncedAt?: Date;
      readonly nextPollAt: Date | null;
      readonly etag?: string;
      readonly isTracked?: boolean;
    },
  ): Promise<void>;

  /** Stores the snapshot and replaces every dependency row whose source PR is `prId`. */
  persistSync(tx: Tx, input: PersistSyncInput): Promise<void>;

  listDependenciesForPr(tx: Tx, fromPrId: string): Promise<readonly StoredPrDependency[]>;

  listAllDependencies(tx: Tx): Promise<readonly StoredPrDependency[]>;

  findDependencyById(tx: Tx, id: string): Promise<StoredPrDependency | null>;

  insertDependency(tx: Tx, input: Omit<StoredPrDependency, 'id'>): Promise<StoredPrDependency>;

  updateDependency(
    tx: Tx,
    id: string,
    patch: Partial<Pick<StoredPrDependency, 'status' | 'toPrId' | 'toRef'>>,
  ): Promise<void>;

  resolvePrIdByRef(tx: Tx, ref: string): Promise<string | null>;

  recordBlockerCommentUnknown(
    tx: Tx,
    input: {
      readonly prId: string;
      readonly payloadHash: string;
      readonly approvalId: string;
      readonly recordedAt: Date;
    },
  ): Promise<void>;
}
