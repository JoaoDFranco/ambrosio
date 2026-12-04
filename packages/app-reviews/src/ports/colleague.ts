// SPDX-License-Identifier: Apache-2.0
// Persistence and agent ports for colleague PR reviews.

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type { Tx } from '@ambrosio/app-kit';
import type { AppError, Iso8601, Result } from '@ambrosio/kernel';
import type { ColleagueReviewBrief, ReviewFinding } from '@ambrosio/schemas';

import type { LearningCandidate } from '@ambrosio/domain-reviews';
import type { ColleagueCheckoutSpec, ColleagueDeniedAction } from '@ambrosio/domain-reviews';
import type { ReviewCommentDraft as DomainReviewCommentDraft } from '@ambrosio/domain-reviews';
import type { ColleagueTriageFinding, TriageDecision } from '@ambrosio/domain-reviews';

import type { GitHubPort, PrRepository, PrRef } from './github.js';

export type { GitHubPort, PrRepository, PrRef };

export type PostedReviewComment = {
  readonly commentId: number;
  readonly path: string;
  readonly line: number | null;
  readonly body: string;
};

export type ColleagueReviewGitHubPort = GitHubPort & {
  listReviewComments(
    ref: PrRef,
    githubReviewId: number,
  ): Promise<Result<readonly PostedReviewComment[], AppError>>;
  postReviewReply(
    ref: PrRef,
    input: { readonly body: string; readonly inReplyToCommentId: number },
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly commentId: number }, AppError>>;
};

export type ExternalReviewStatus =
  'draft' | 'ready' | 'posting' | 'posted' | 'unknown' | 'abandoned';

export type StoredExternalReview = {
  readonly id: string;
  readonly prId: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly brief: ColleagueReviewBrief;
  readonly execution: 'off' | 'sandboxed';
  readonly status: ExternalReviewStatus;
  readonly postedReviewId: number | null;
  readonly summaryBody: string | null;
  readonly round: number;
  readonly payloadHash: string | null;
  readonly isFromOrganization: boolean;
};

export type StoredReviewNote = {
  readonly id: string;
  readonly reviewId: string;
  readonly findingId: string | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly body: string;
};

export type StoredReviewCommentDraft = DomainReviewCommentDraft & {
  readonly id: string;
  readonly kind: 'comment' | 'reply';
  readonly inReplyToCommentId: number | null;
  readonly threadId: string | null;
};

export type StoredColleagueFinding = ColleagueTriageFinding & {
  readonly finding: ReviewFinding | null;
};

export type FollowUpReply = {
  readonly threadId: string;
  readonly commentId: number;
  readonly path: string | null;
  readonly line: number | null;
  readonly body: string;
  readonly postedAt: Iso8601;
};

export type ColleagueCheckoutResult = {
  readonly workspacePath: string;
  readonly headSha: string;
  readonly changedPaths: readonly string[];
  readonly description: string;
  readonly ticketText: string;
  readonly diffPathsAtHead: ReadonlySet<string>;
  readonly untrustedTexts: readonly { readonly source: string; readonly text: string }[];
};

export type MergedPrContext = {
  readonly repo: string;
  readonly number: number;
  readonly mergeSha: string;
  readonly mergedAt: Iso8601;
  readonly reverted: boolean;
  /** True when the pull request was written by the user; such pull requests never become learning sources. */
  readonly writtenByMe: boolean;
  readonly changedPaths: readonly string[];
  readonly flaggedHunkIds: ReadonlySet<string>;
};

export type LensRunInput = {
  readonly workspacePath: string;
  readonly configSource: 'base';
  /** When set, only changes after this head commit are in scope. */
  readonly sinceHeadSha: string | null;
  readonly executionAllowed: boolean;
  readonly untrustedTexts: readonly string[];
  readonly manualReviewPaths: readonly string[];
};

export type VerifyFindingsInput = {
  readonly workspacePath: string;
  readonly configSource: 'base';
  readonly candidates: readonly ReviewFinding[];
};

export type DraftCommentsInput = {
  readonly keptFindings: readonly ColleagueTriageFinding[];
  readonly notes: readonly StoredReviewNote[];
  readonly brief: ColleagueReviewBrief;
  readonly tone: string;
};

export type DraftCommentsResult = {
  readonly summaryBody: string;
  readonly suggestions: readonly {
    readonly findingId: string;
    readonly path: string;
    readonly line: number;
    readonly side: 'LEFT' | 'RIGHT';
    readonly startLine?: number;
    readonly body: string;
    readonly suggestionVerified: boolean;
    readonly decision: TriageDecision;
  }[];
};

export type LearningHumanSignal = {
  readonly kind: 'note' | 'triage' | 'draft_edit';
  readonly reviewId: string;
  readonly findingId?: string;
  readonly body?: string;
};

export type LearningBagSignal = {
  readonly kind: 'review_commenter_edit';
  readonly draftId: string;
  readonly body: string;
};

export interface ColleagueReviewRepository {
  insertReview(
    tx: Tx,
    input: Omit<
      StoredExternalReview,
      'postedReviewId' | 'summaryBody' | 'payloadHash' | 'isFromOrganization'
    > & {
      readonly isFromOrganization?: boolean;
      readonly postedReviewId?: number | null;
      readonly summaryBody?: string | null;
      readonly payloadHash?: string | null;
    },
  ): Promise<StoredExternalReview>;

  findById(tx: Tx, id: string): Promise<StoredExternalReview | null>;

  updateReview(
    tx: Tx,
    id: string,
    patch: Partial<
      Pick<
        StoredExternalReview,
        'status' | 'headSha' | 'postedReviewId' | 'summaryBody' | 'payloadHash' | 'round'
      >
    >,
  ): Promise<void>;

  listFindings(tx: Tx, reviewId: string): Promise<readonly StoredColleagueFinding[]>;

  replaceFindings(
    tx: Tx,
    reviewId: string,
    findings: readonly StoredColleagueFinding[],
  ): Promise<void>;

  updateFinding(
    tx: Tx,
    reviewId: string,
    findingId: string,
    patch: Partial<ColleagueTriageFinding>,
  ): Promise<void>;

  insertNote(tx: Tx, note: Omit<StoredReviewNote, 'id'>): Promise<StoredReviewNote>;

  listNotes(tx: Tx, reviewId: string): Promise<readonly StoredReviewNote[]>;

  listDrafts(tx: Tx, reviewId: string): Promise<readonly StoredReviewCommentDraft[]>;

  insertDraft(
    tx: Tx,
    draft: Omit<StoredReviewCommentDraft, 'id'> & { readonly id?: string },
  ): Promise<StoredReviewCommentDraft>;

  updateDraft(tx: Tx, draftId: string, patch: Partial<StoredReviewCommentDraft>): Promise<void>;

  findDraftById(tx: Tx, draftId: string): Promise<StoredReviewCommentDraft | null>;

  listPostedGithubCommentIds(tx: Tx, reviewId: string): Promise<readonly number[]>;

  findPostedReview(
    tx: Tx,
    input: { readonly prId: string; readonly headSha: string; readonly payloadHash: string },
  ): Promise<{ readonly githubReviewId: number } | null>;

  listReviewsByPrId(tx: Tx, prId: string): Promise<readonly StoredExternalReview[]>;

  listPostedFindingFingerprints(tx: Tx, prId: string): Promise<readonly string[]>;

  recordPostedReview(
    tx: Tx,
    input: {
      readonly prId: string;
      readonly headSha: string;
      readonly payloadHash: string;
      readonly githubReviewId: number;
    },
  ): Promise<void>;

  listFollowUpReplies(tx: Tx, reviewId: string): Promise<readonly FollowUpReply[]>;

  listLearningCandidates(tx: Tx, prId: string): Promise<readonly LearningCandidate[]>;

  replaceLearningCandidates(
    tx: Tx,
    prId: string,
    candidates: readonly LearningCandidate[],
  ): Promise<void>;

  getMergedPrContext(tx: Tx, prId: string): Promise<MergedPrContext | null>;
}

export type ColleagueCheckoutScope = {
  /** When set, changed paths and diff cover only the commits after this head. */
  readonly sinceHeadSha: string | null;
};

export interface ColleagueCheckout {
  checkout(
    ref: PrRef,
    spec: ColleagueCheckoutSpec,
    deniedActions: readonly ColleagueDeniedAction[],
    scope?: ColleagueCheckoutScope,
  ): Promise<Result<ColleagueCheckoutResult, AppError>>;

  readHeadSha(ref: PrRef): Promise<Result<string, AppError>>;
}

export interface ColleagueReviewAgents {
  runLenses(input: LensRunInput): Promise<Result<readonly ReviewFinding[], AppError>>;

  /** Independently re-checks lens candidates and returns the findings that hold up. */
  verifyFindings(input: VerifyFindingsInput): Promise<Result<readonly ReviewFinding[], AppError>>;

  draftComments(input: DraftCommentsInput): Promise<Result<DraftCommentsResult, AppError>>;
}

export interface ColleagueLearningSink {
  recordHumanSignal(signal: LearningHumanSignal): Promise<void>;

  recordBagSignal(signal: LearningBagSignal): Promise<void>;

  storeCandidates(candidates: readonly LearningCandidate[]): Promise<void>;

  withdrawOnRevert(pullRequestRef: string): Promise<void>;
}

export type BriefDefaults = {
  readonly global: Partial<ColleagueReviewBrief>;
  readonly repo: Partial<ColleagueReviewBrief>;
};

export interface ColleagueBriefDefaults {
  getDefaults(repo: string): Promise<BriefDefaults>;
}
