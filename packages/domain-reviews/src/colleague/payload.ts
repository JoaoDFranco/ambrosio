// SPDX-License-Identifier: Apache-2.0
// Posted colleague review payload: COMMENT-only, head-bound, optional disclosure footer.

import {
  CanonicalJsonError,
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  COLLEAGUE_REVIEW_DISCLOSURE,
  type PostedReviewPayload as SchemaPostedReviewPayload,
} from '@ambrosio/schemas';

import type { ReviewCommentDraft } from './drafts';

export type PostedReviewPayload = SchemaPostedReviewPayload;

export const DISCLOSURE_LINE = COLLEAGUE_REVIEW_DISCLOSURE;

export type ColleagueReviewForPayload = {
  readonly headSha: string;
  readonly summaryBody: string;
};

export type BuildPostedReviewPayloadResult = {
  readonly payload: PostedReviewPayload;
  readonly payloadHash: string;
};

function inlineDrafts(drafts: readonly ReviewCommentDraft[]): readonly ReviewCommentDraft[] {
  return drafts.filter((draft) => draft.decision === 'post' || draft.decision === 'edit');
}

function draftToPostedComment(draft: ReviewCommentDraft): PostedReviewPayload['comments'][number] {
  const comment: PostedReviewPayload['comments'][number] = {
    path: draft.path,
    line: draft.line,
    side: draft.side,
    body: draft.body,
  };
  if (draft.startLine !== undefined) {
    return { ...comment, start_line: draft.startLine };
  }
  return comment;
}

/** Builds the GitHub create-review payload and canonical hash; only post and edit drafts inline. */
export function buildPostedReviewPayload(
  review: ColleagueReviewForPayload,
  drafts: readonly ReviewCommentDraft[],
  options: { readonly disclosureOn: boolean },
): Result<BuildPostedReviewPayloadResult, AppError> {
  const summary = review.summaryBody.trim();
  const body =
    options.disclosureOn && summary.length > 0
      ? `${summary}\n\n${DISCLOSURE_LINE}`
      : options.disclosureOn
        ? DISCLOSURE_LINE
        : summary;
  const payload: PostedReviewPayload = {
    event: 'COMMENT',
    commit_id: review.headSha,
    body,
    comments: inlineDrafts(drafts).map((draft) => draftToPostedComment(draft)),
  };
  try {
    return ok({ payload, payloadHash: hashPayload(payload) });
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'review payload cannot be canonicalized'));
    }
    throw error;
  }
}

export type PostableBinding = {
  readonly headSha: string;
  readonly payloadHash?: string;
};

type ReviewEventPayload = Omit<PostedReviewPayload, 'event'> & {
  readonly event?: string;
};

/** Refuses approve or request-changes events and rejects stale head SHA bindings. */
export function assertPostable(
  payload: ReviewEventPayload,
  currentHeadSha: string,
  binding: PostableBinding,
): Result<PostedReviewPayload, AppError> {
  const eventCheck = assertCommentOnlyEvent(payload.event ?? 'COMMENT');
  if (!eventCheck.ok) {
    return eventCheck;
  }
  if (payload.commit_id !== currentHeadSha) {
    return err(appError('stale', 'head SHA changed; rebuild the preview'));
  }
  if (binding.headSha !== currentHeadSha) {
    return err(appError('stale', 'approval binding no longer matches head SHA'));
  }
  if (binding.payloadHash !== undefined && binding.payloadHash.length > 0) {
    try {
      const currentHash = hashPayload(payload);
      if (currentHash !== binding.payloadHash) {
        return err(appError('stale', 'payload hash no longer matches approval binding'));
      }
    } catch (error) {
      if (error instanceof CanonicalJsonError) {
        return err(appError('validation_failed', 'review payload cannot be canonicalized'));
      }
      throw error;
    }
  }
  return ok({ ...payload, event: 'COMMENT' });
}

/** Gateway guard for forbidden review events before post. */
export function assertCommentOnlyEvent(event: string): Result<'COMMENT', AppError> {
  if (event === 'COMMENT') {
    return ok('COMMENT');
  }
  return err(appError('forbidden', 'colleague reviews may only post COMMENT events'));
}
