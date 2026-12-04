// SPDX-License-Identifier: Apache-2.0
// Draft comment lifecycle for colleague reviews; persisted state derives from stored columns.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { TriageDecision } from './triage';

/** Persisted draft states derived from review_comment_draft columns only. */
export const DRAFT_STATES = ['posted', 'approved', 'pending'] as const;
export type PersistedDraftState = (typeof DRAFT_STATES)[number];

export type DraftSide = 'LEFT' | 'RIGHT';

export type ReviewCommentDraft = {
  readonly externalReviewId: string;
  readonly findingId: string;
  readonly path: string;
  readonly line: number;
  readonly side: DraftSide;
  readonly startLine?: number;
  readonly body: string;
  readonly decision: TriageDecision;
  readonly payloadHash: string | null;
  readonly approvalToken: string | null;
  readonly githubCommentId: number | null;
};

export type DraftOperationOutcome = 'edited' | 'voided';

const SUGGESTION_BLOCK_PATTERN = /```suggestion[\s\S]*?```/;

export function bodyContainsSuggestionBlock(body: string): boolean {
  return SUGGESTION_BLOCK_PATTERN.test(body);
}

/** Posted when a GitHub comment id exists; approved when a token exists; otherwise pending. */
export function derivePersistedDraftState(draft: ReviewCommentDraft): PersistedDraftState {
  if (draft.githubCommentId !== null) {
    return 'posted';
  }
  if (draft.approvalToken !== null && draft.approvalToken.length > 0) {
    return 'approved';
  }
  return 'pending';
}

export type CreateDraftInput = {
  readonly externalReviewId: string;
  readonly findingId: string;
  readonly decision: TriageDecision;
  readonly path: string;
  readonly line: number;
  readonly side: DraftSide;
  readonly startLine?: number;
  readonly body: string;
  readonly diffPathsAtHead: ReadonlySet<string>;
  readonly suggestionVerified: boolean;
};

function pathInDiff(path: string, diffPaths: ReadonlySet<string>): boolean {
  return diffPaths.has(path);
}

/** Creates a draft only for post or edit triage; validates anchors and suggestion blocks. */
export function createDraft(input: CreateDraftInput): Result<ReviewCommentDraft, AppError> {
  if (input.decision !== 'post' && input.decision !== 'edit') {
    return err(appError('validation_failed', 'drafts exist only for post or edit decisions'));
  }
  if (input.line < 1) {
    return err(appError('validation_failed', 'line must be positive'));
  }
  if (input.startLine !== undefined && input.startLine >= input.line) {
    return err(appError('validation_failed', 'start line must precede line'));
  }
  if (!pathInDiff(input.path, input.diffPathsAtHead)) {
    return err(appError('validation_failed', 'path must appear in the diff at the head SHA'));
  }
  if (bodyContainsSuggestionBlock(input.body) && !input.suggestionVerified) {
    return err(appError('validation_failed', 'suggestion blocks require verifier confirmation'));
  }
  return ok({
    externalReviewId: input.externalReviewId,
    findingId: input.findingId,
    path: input.path,
    line: input.line,
    side: input.side,
    ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
    body: input.body,
    decision: input.decision,
    payloadHash: null,
    approvalToken: null,
    githubCommentId: null,
  });
}

export type EditDraftResult = {
  readonly draft: ReviewCommentDraft;
  readonly outcome?: DraftOperationOutcome;
};

/** Editing an approved draft clears approval and returns a transient edited outcome. */
export function editDraft(
  draft: ReviewCommentDraft,
  body: string,
  options: { readonly suggestionVerified: boolean },
): Result<EditDraftResult, AppError> {
  if (draft.githubCommentId !== null) {
    return err(appError('conflict', 'posted drafts cannot be edited'));
  }
  if (bodyContainsSuggestionBlock(body) && !options.suggestionVerified) {
    return err(appError('validation_failed', 'suggestion blocks require verifier confirmation'));
  }
  const wasApproved = derivePersistedDraftState(draft) === 'approved';
  return ok({
    draft: {
      ...draft,
      body,
      approvalToken: null,
      payloadHash: null,
    },
    ...(wasApproved ? { outcome: 'edited' as const } : {}),
  });
}

export type HeadChangeDraftResult = {
  readonly draft: ReviewCommentDraft;
  readonly outcome?: DraftOperationOutcome;
};

/** Clears approval binding on unposted drafts when the head SHA moves; posted drafts unchanged. */
export function voidDraftsOnHeadChange(
  drafts: readonly ReviewCommentDraft[],
  newHeadSha: string,
): readonly HeadChangeDraftResult[] {
  void newHeadSha;
  return drafts.map((draft) => {
    if (draft.githubCommentId !== null) {
      return { draft };
    }
    return {
      draft: {
        ...draft,
        approvalToken: null,
        payloadHash: null,
      },
      outcome: 'voided',
    };
  });
}
