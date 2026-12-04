// SPDX-License-Identifier: Apache-2.0
import type { GitHubPort } from './github';
import type { PostedReviewPayload } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

describe('GitHubPort surface', () => {
  it('GitHubPort type has no merge, approve, or request-changes methods', () => {
    type PortKeys = keyof GitHubPort;
    type Forbidden =
      'merge' | 'approve' | 'requestChanges' | 'push' | 'resolveThread' | 'hideComment';
    type AssertMissing = {
      [K in Forbidden]: K extends PortKeys ? never : true;
    };
    const check: AssertMissing = {
      merge: true,
      approve: true,
      requestChanges: true,
      push: true,
      resolveThread: true,
      hideComment: true,
    };
    expect(check.merge).toBe(true);
  });

  it('createCommentReview payload event is the COMMENT literal', () => {
    type ReviewEvent = Parameters<GitHubPort['createCommentReview']>[1]['event'];
    type IsExactlyComment = [ReviewEvent] extends ['COMMENT']
      ? ['COMMENT'] extends [ReviewEvent]
        ? true
        : false
      : false;
    const exact: IsExactlyComment = true;
    expect(exact).toBe(true);
    const payload: PostedReviewPayload = {
      event: 'COMMENT',
      commit_id: 'a'.repeat(40),
      body: 'review',
      comments: [],
    };
    expect(payload.event).toBe('COMMENT');
  });
});
