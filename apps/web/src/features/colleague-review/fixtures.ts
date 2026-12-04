// SPDX-License-Identifier: Apache-2.0
/** Shared neutral fixtures for the colleague review tests. */

import type { ExternalReviewResponse, ReviewCommentDraft } from '@ambrosio/schemas';

export const EXTERNAL_ID = '33333333-3333-4333-8333-333333333333';
export const HEAD_SHA = 'f'.repeat(40);

export function externalReview(
  overrides: Partial<ExternalReviewResponse> = {},
): ExternalReviewResponse {
  return {
    id: EXTERNAL_ID,
    prId: 46,
    headSha: HEAD_SHA,
    status: 'ready',
    brief: { focus: [], depth: 'standard', tone: 'neutral', commentBudget: 5, execution: 'off' },
    ...overrides,
  };
}

export const DRAFTS: readonly ReviewCommentDraft[] = [
  {
    kind: 'comment',
    finding: 'f-1',
    decision: 'post',
    path: 'src/a.ts',
    line: 10,
    side: 'RIGHT',
    body: 'Consider a bounded retry here.',
  },
  {
    kind: 'comment',
    finding: 'f-2',
    decision: 'post',
    path: 'src/b.ts',
    line: 4,
    side: 'RIGHT',
    body: 'This name hides the unit.',
  },
];
