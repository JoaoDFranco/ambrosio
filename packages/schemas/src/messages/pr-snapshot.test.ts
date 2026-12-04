// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  PR_DEPENDENCY_SOURCES,
  PR_DEPENDENCY_STATUSES,
  PrDependency,
  PrSnapshot,
  PrState,
} from './pr-snapshot';

const exampleSnapshot = {
  pr: {
    repo: 'acme/monolith',
    number: 12345,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    ci: { state: 'failing', failing: [{ name: 'bazel-ci', excerpt: '...' }] },
    unresolvedThreads: 2,
    ticketKeys: ['DEMO-0000'],
    workItemExternalKey: 'DEMO-0000',
    title: 'Example change',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: false,
  },
  dependencies: [
    {
      kind: 'deploy_after',
      to: 'acme/data-service#45',
      environment: 'prod',
      source: 'body_marker',
      status: 'open',
    },
  ],
  blockedBy: ['acme/data-service#45 not deployed to prod'],
};

describe('pr-snapshot', () => {
  it('accepts the example snapshot', () => {
    expect(Value.Check(PrSnapshot, exampleSnapshot)).toBe(true);
    expect(Value.Check(PrState, exampleSnapshot.pr)).toBe(true);
  });

  it('accepts a null work item key and rejects a missing or unknown pull request field', () => {
    expect(Value.Check(PrState, { ...exampleSnapshot.pr, workItemExternalKey: null })).toBe(true);
    for (const field of ['title', 'createdAt', 'authoredByAgent', 'workItemExternalKey']) {
      const rest: Record<string, unknown> = { ...exampleSnapshot.pr };
      Reflect.deleteProperty(rest, field);
      expect(Value.Check(PrState, rest)).toBe(false);
    }
    expect(Value.Check(PrState, { ...exampleSnapshot.pr, authorLogin: 'someone' })).toBe(false);
    expect(Value.Check(PrState, { ...exampleSnapshot.pr, createdAt: 'yesterday' })).toBe(false);
    expect(Value.Check(PrState, { ...exampleSnapshot.pr, workItemExternalKey: '' })).toBe(false);
  });

  it('rejects a dependency with neither to nor gate', () => {
    expect(
      Value.Check(PrDependency, {
        kind: 'merge_after',
        source: 'human',
        status: 'open',
      }),
    ).toBe(false);
  });

  it('accepts gate-only edges and exports dependency vocabularies', () => {
    expect(
      Value.Check(PrDependency, {
        kind: 'deploy_after',
        gate: 'migration-applied:prod',
        source: 'inferred',
        status: 'open',
      }),
    ).toBe(true);
    expect(PR_DEPENDENCY_SOURCES).toContain('body_marker');
    expect(PR_DEPENDENCY_STATUSES).toEqual(['open', 'satisfied', 'dismissed']);
  });
});
