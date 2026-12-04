// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  COLLEAGUE_REVIEW_DISCLOSURE,
  ColleagueReview,
  ColleagueReviewBrief,
  PostedReviewPayload,
  ReviewCommentDraft,
} from './colleague-review';

const gitSha = '9'.repeat(40);
const payloadHash = `sha256:${'a'.repeat(64)}`;

const colleagueReview = {
  review: 'xr_07',
  pr: 'acme/monolith#88',
  headSha: gitSha,
  brief: {
    focus: ['rollback of the migration', 'flag scope'],
    depth: 'standard',
    tone: 'direct and kind',
    commentBudget: 5,
    execution: 'off',
  },
  drafts: [
    {
      finding: 'f_3',
      decision: 'post',
      kind: 'comment',
      path: 'src/metrics/open-rate.ts',
      line: 88,
      side: 'RIGHT',
      body: 'With the flag off for an org, this branch still reads the new column.',
    },
    {
      finding: 'f_4',
      decision: 'post',
      kind: 'reply',
      inReplyToCommentId: 120045,
      path: 'src/metrics/open-rate.ts',
      line: 90,
      side: 'RIGHT',
      body: 'Follow-up on the legacy path.',
    },
    { finding: 'f_5', decision: 'private', note: 'Fine: handled in the follow-up PR' },
  ],
  payload: {
    event: 'COMMENT',
    commit_id: gitSha,
    body: `Summary with batched nits\n\n${COLLEAGUE_REVIEW_DISCLOSURE}`,
    comments: [
      {
        path: 'src/metrics/open-rate.ts',
        line: 88,
        side: 'RIGHT',
        body: 'With the flag off for an org, this branch still reads the new column.',
      },
    ],
  },
  payloadHash,
  approvalToken: null,
};

describe('colleague-review', () => {
  it('accepts the example colleague review and requires reply parent id', () => {
    expect(Value.Check(ColleagueReview, colleagueReview)).toBe(true);
    expect(Value.Check(ColleagueReviewBrief, colleagueReview.brief)).toBe(true);
    expect(
      Value.Check(ReviewCommentDraft, {
        finding: 'f_x',
        decision: 'post',
        kind: 'reply',
        path: 'a.ts',
        line: 1,
        side: 'LEFT',
        body: 'missing parent',
      }),
    ).toBe(false);
  });

  it('PostedReviewPayload accepts COMMENT only', () => {
    expect(Value.Check(PostedReviewPayload, colleagueReview.payload)).toBe(true);
    expect(Value.Check(PostedReviewPayload, { ...colleagueReview.payload, event: 'APPROVE' })).toBe(
      false,
    );
    expect(
      Value.Check(PostedReviewPayload, {
        ...colleagueReview.payload,
        event: 'REQUEST_CHANGES',
      }),
    ).toBe(false);
  });

  it('exports the drafted-with-Ambrosio disclosure line', () => {
    expect(COLLEAGUE_REVIEW_DISCLOSURE).toContain('Ambrosio');
  });
});
