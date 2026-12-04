// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { PrSnapshot } from '@ambrosio/schemas';

import {
  computeBlockedBy,
  computeMergeReadiness,
  deriveCiState,
  deriveReviewState,
} from './blocking';

function snapshot(overrides: Partial<PrSnapshot['pr']> = {}): PrSnapshot {
  return {
    pr: {
      repo: 'acme/monolith',
      number: 10,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
      ci: { state: 'passing', failing: [] },
      unresolvedThreads: 0,
      ticketKeys: [],
      workItemExternalKey: null,
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
      ...overrides,
    },
    dependencies: [],
    blockedBy: [],
  };
}

describe('computeBlockedBy', () => {
  it('returns separate reasons for CI, review, merge_after and deploy_after blockers', () => {
    const blocked = computeBlockedBy(
      snapshot({
        reviewDecision: 'REVIEW_REQUIRED',
        ci: { state: 'failing', failing: [{ name: 'ci', excerpt: 'x' }] },
      }),
      [
        {
          kind: 'merge_after',
          to: 'acme/other#2',
          source: 'body_marker',
          status: 'open',
        },
        {
          kind: 'deploy_after',
          to: 'acme/data-service#45',
          environment: 'prod',
          source: 'body_marker',
          status: 'open',
        },
      ],
    );
    expect(blocked.map((reason) => reason.kind)).toEqual([
      'ci',
      'review',
      'dependency',
      'deploy_gate',
    ]);
    expect(blocked.some((reason) => reason.text.includes('acme/data-service#45'))).toBe(true);
  });

  it('reports no CI run for conflicting PRs and flags inferred deployments', () => {
    const conflict = computeBlockedBy(
      snapshot({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      [],
    );
    expect(conflict).toEqual([{ kind: 'ci', text: 'no CI run until conflicts are resolved' }]);

    const inferred = computeBlockedBy(
      snapshot(),
      [
        {
          kind: 'deploy_after',
          to: 'acme/data-service#45',
          environment: 'prod',
          source: 'inferred',
          status: 'open',
        },
      ],
      [{ ref: 'acme/data-service#45', environment: 'prod', inferred: true, deployed: true }],
    );
    expect(inferred[0]?.inferred).toBe(true);
  });
});

describe('merge readiness', () => {
  it('requires approval, green checks, mergeable state and satisfied dependencies', () => {
    const readySnapshot = snapshot();
    expect(deriveCiState(readySnapshot)).toBe('passing');
    expect(deriveReviewState(readySnapshot)).toBe('approved');
    expect(computeMergeReadiness(readySnapshot, [])).toBe(true);
    expect(
      computeMergeReadiness(readySnapshot, [
        {
          kind: 'merge_after',
          to: 'acme/other#1',
          source: 'human',
          status: 'open',
        },
      ]),
    ).toBe(false);
    expect(
      computeMergeReadiness(snapshot({ mergeable: 'CONFLICTING', reviewDecision: 'APPROVED' }), []),
    ).toBe(false);
  });
});
