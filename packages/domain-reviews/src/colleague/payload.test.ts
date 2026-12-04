// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ReviewCommentDraft } from './drafts';
import {
  DISCLOSURE_LINE,
  assertCommentOnlyEvent,
  assertPostable,
  buildPostedReviewPayload,
} from './payload';

describe('colleague payload', () => {
  const drafts: ReviewCommentDraft[] = [
    {
      externalReviewId: 'xr_1',
      findingId: 'f_1',
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      body: 'Please double-check this branch.',
      decision: 'post',
      payloadHash: null,
      approvalToken: null,
      githubCommentId: null,
    },
  ];

  it('payload event is always COMMENT with commit_id equal to the head SHA', () => {
    const built = buildPostedReviewPayload({ headSha: 'head123', summaryBody: 'Summary' }, drafts, {
      disclosureOn: true,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value.payload.event).toBe('COMMENT');
      expect(built.value.payload.commit_id).toBe('head123');
    }
  });

  it('APPROVE and REQUEST_CHANGES are refused and a moved head returns stale', () => {
    expect(assertCommentOnlyEvent('APPROVE').ok).toBe(false);
    expect(assertCommentOnlyEvent('REQUEST_CHANGES').ok).toBe(false);

    const built = buildPostedReviewPayload({ headSha: 'head123', summaryBody: 'Summary' }, drafts, {
      disclosureOn: false,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const { payload, payloadHash } = built.value;

    const approveResult = assertPostable({ ...payload, event: 'APPROVE' }, 'head123', {
      headSha: 'head123',
      payloadHash,
    });
    expect(approveResult.ok).toBe(false);
    if (!approveResult.ok) {
      expect(approveResult.error.code).toBe('forbidden');
    }

    const requestChangesResult = assertPostable(
      { ...payload, event: 'REQUEST_CHANGES' },
      'head123',
      {
        headSha: 'head123',
        payloadHash,
      },
    );
    expect(requestChangesResult.ok).toBe(false);
    if (!requestChangesResult.ok) {
      expect(requestChangesResult.error.code).toBe('forbidden');
    }

    const staleCommit = assertPostable(payload, 'other', {
      headSha: 'head123',
      payloadHash,
    });
    expect(staleCommit.ok).toBe(false);
    if (!staleCommit.ok) {
      expect(staleCommit.error.code).toBe('stale');
    }

    const staleBindingHead = assertPostable(payload, 'head123', {
      headSha: 'other',
      payloadHash,
    });
    expect(staleBindingHead.ok).toBe(false);
    if (!staleBindingHead.ok) {
      expect(staleBindingHead.error.code).toBe('stale');
    }

    const staleHash = assertPostable(payload, 'head123', {
      headSha: 'head123',
      payloadHash: 'wrong-hash',
    });
    expect(staleHash.ok).toBe(false);
    if (!staleHash.ok) {
      expect(staleHash.error.code).toBe('stale');
    }

    const okResult = assertPostable(payload, 'head123', {
      headSha: 'head123',
      payloadHash,
    });
    expect(okResult.ok).toBe(true);
  });

  it('disclosure line is appended when review.others.disclosure is on and omitted when off', () => {
    const withLine = buildPostedReviewPayload(
      { headSha: 'head123', summaryBody: 'Summary text' },
      drafts,
      { disclosureOn: true },
    );
    expect(withLine.ok).toBe(true);
    if (withLine.ok) {
      expect(withLine.value.payload.body.endsWith(DISCLOSURE_LINE)).toBe(true);
    }

    const without = buildPostedReviewPayload(
      { headSha: 'head123', summaryBody: 'Summary text' },
      drafts,
      { disclosureOn: false },
    );
    expect(without.ok).toBe(true);
    if (without.ok) {
      expect(without.value.payload.body).toBe('Summary text');
      expect(without.value.payload.body.includes(DISCLOSURE_LINE)).toBe(false);
    }
  });
});
