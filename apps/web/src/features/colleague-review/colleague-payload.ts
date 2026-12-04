// SPDX-License-Identifier: Apache-2.0
/** Builds the exact colleague review payload the server previews: COMMENT only, bound to the head. */

import { hashPayload } from '@ambrosio/kernel';
import {
  COLLEAGUE_REVIEW_DISCLOSURE,
  type PostedReviewPayload,
  type ReviewCommentDraft,
} from '@ambrosio/schemas';

export type InlineCommentDraft = Extract<
  ReviewCommentDraft,
  { readonly kind: 'comment' | 'reply' }
>;

export function isInlineDraft(draft: ReviewCommentDraft): draft is InlineCommentDraft {
  return draft.decision === 'post' || draft.decision === 'edit';
}

export type ColleaguePayload = {
  readonly payload: PostedReviewPayload;
  readonly payloadHash: string;
};

export function buildColleaguePayload(
  headSha: string,
  drafts: readonly ReviewCommentDraft[],
  disclosureOn: boolean,
): ColleaguePayload {
  const payload: PostedReviewPayload = {
    event: 'COMMENT',
    commit_id: headSha,
    body: disclosureOn ? COLLEAGUE_REVIEW_DISCLOSURE : '',
    comments: drafts.filter(isInlineDraft).map((draft) => ({
      path: draft.path,
      line: draft.line,
      side: draft.side,
      body: draft.body,
      ...(draft.startLine !== undefined ? { start_line: draft.startLine } : {}),
    })),
  };
  return { payload, payloadHash: hashPayload(payload) };
}

export function previewText(payload: PostedReviewPayload): string {
  const lines = payload.comments.map(
    (comment) => `${comment.path}:${comment.line}\n${comment.body}`,
  );
  return [payload.body, ...lines].filter((part) => part.length > 0).join('\n\n');
}
