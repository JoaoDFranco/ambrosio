// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  CreateExternalReviewRequest,
  CreatePrDependencyRequest,
  FindingVerdictRequest,
  FollowUpListResponse,
  PostExternalReviewRequest,
  PostOwnReviewRequest,
  PrDependencyParams,
  PrParams,
  REVIEWS_ROUTES,
  TriageExternalReviewRequest,
} from './reviews';

const headSha = 'c'.repeat(40);
const sha256 = `sha256:${'d'.repeat(64)}`;

describe('reviews API schemas', () => {
  it('registers twenty reviews module routes including follow-ups and reply post', () => {
    expect(REVIEWS_ROUTES).toHaveLength(20);
    const paths = REVIEWS_ROUTES.map((route) => route.path);
    expect(paths).toContain('/external-reviews/{id}/follow-ups');
    expect(paths).toContain('/external-reviews/{id}/replies/{draftId}/post');
  });

  it('CreatePrDependencyRequest omits source and requires fromPr with toPr, gate, or both', () => {
    expect(
      Value.Check(CreatePrDependencyRequest, {
        kind: 'deploy_after',
        fromPr: 'acme/monolith#1',
        gate: 'migration-applied:prod',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreatePrDependencyRequest, {
        kind: 'stacked_on',
        fromPr: 'acme/monolith#1',
        toPr: 'acme/monolith#99',
        source: 'human',
      }),
    ).toBe(false);
    expect(
      Value.Check(CreatePrDependencyRequest, {
        kind: 'merge_after',
        fromPr: 'acme/monolith#1',
        toPr: 'acme/monolith#2',
        gate: 'ci:green',
      }),
    ).toBe(true);
  });

  it('pull request and dependency path ids use positive integers, not UUIDs', () => {
    expect(Value.Check(PrParams, { id: 42 })).toBe(true);
    expect(Value.Check(PrParams, { id: '018f1234-5678-7890-abcd-ef1234567890' })).toBe(false);
    expect(Value.Check(PrDependencyParams, { id: 1 })).toBe(true);
    expect(Value.Check(PrDependencyParams, { id: '018f1234-5678-7890-abcd-ef1234567890' })).toBe(
      false,
    );
  });

  it('FollowUpListResponse accepts text thread ids and nullable path and line', () => {
    expect(
      Value.Check(FollowUpListResponse, {
        items: [
          {
            threadId: 'PRRT_kwDOExample',
            commentId: 1,
            path: null,
            line: null,
            body: 'follow up',
            author: 'reviewer',
            postedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(FollowUpListResponse, {
        items: [
          {
            threadId: 1,
            commentId: 1,
            path: 'src/a.ts',
            line: 10,
            body: 'follow up',
            author: 'reviewer',
            postedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(false);
  });

  it('FindingVerdictRequest requires headSha for stale binding', () => {
    expect(
      Value.Check(FindingVerdictRequest, {
        verdict: 'accepted',
        headSha,
      }),
    ).toBe(true);
    expect(
      Value.Check(FindingVerdictRequest, {
        verdict: 'accepted',
      }),
    ).toBe(false);
  });

  it('PostOwnReviewRequest and PostExternalReviewRequest carry no review event field', () => {
    expect(
      Value.Check(PostOwnReviewRequest, {
        headSha,
        findingIds: ['018f1234-5678-7890-abcd-ef1234567890'],
      }),
    ).toBe(true);
    expect(
      Value.Check(PostExternalReviewRequest, {
        headSha,
        payloadHash: sha256,
        event: 'REQUEST_CHANGES',
      }),
    ).toBe(false);
  });

  it('CreateExternalReviewRequest accepts repo and number or a PR URL with brief', () => {
    const brief = {
      focus: ['rollback'],
      depth: 'standard' as const,
      tone: 'direct',
      commentBudget: 3,
      execution: 'off' as const,
    };
    expect(
      Value.Check(CreateExternalReviewRequest, {
        repo: 'acme/monolith',
        number: 1,
        brief,
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateExternalReviewRequest, {
        url: 'https://github.com/acme/monolith/pull/1',
        brief,
      }),
    ).toBe(true);
  });

  it('TriageExternalReviewRequest accepts private decisions with optional notes', () => {
    expect(
      Value.Check(TriageExternalReviewRequest, {
        items: [
          {
            findingId: '018f1234-5678-7890-abcd-ef1234567890',
            decision: 'private',
            note: 'handled elsewhere',
          },
        ],
      }),
    ).toBe(true);
  });
});
