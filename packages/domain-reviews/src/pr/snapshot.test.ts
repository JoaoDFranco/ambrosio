// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { diffSnapshots, type PrSnapshotForDiff } from './snapshot';

function baseSnapshot(overrides: Partial<PrSnapshotForDiff> = {}): PrSnapshotForDiff {
  return {
    pr: {
      repo: 'acme/monolith',
      number: 1,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'REVIEW_REQUIRED',
      ci: { state: 'passing', failing: [] },
      unresolvedThreads: 0,
      ticketKeys: ['DEMO-1'],
      workItemExternalKey: 'DEMO-1',
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
    },
    dependencies: [],
    blockedBy: [],
    headSha: 'a'.repeat(40),
    baseRef: 'main',
    headRef: 'feature/a',
    mergedAt: null,
    closedAt: null,
    ...overrides,
  };
}

describe('diffSnapshots', () => {
  it('returns a single detected change for the first snapshot', () => {
    const next = baseSnapshot();
    expect(diffSnapshots(null, next)).toEqual([{ kind: 'pr.detected', group: 'state' }]);
  });

  it('emits ordered changes for head SHA, CI and review updates and none when identical', () => {
    const previous = baseSnapshot();
    const next = baseSnapshot({
      headSha: 'b'.repeat(40),
      pr: {
        ...previous.pr,
        reviewDecision: 'APPROVED',
        ci: { state: 'failing', failing: [{ name: 'bazel-ci', excerpt: 'failed' }] },
      },
    });
    const changes = diffSnapshots(previous, next);
    expect(changes.map((change) => change.group)).toEqual(['headSha', 'reviewDecision', 'ci']);
    expect(changes.every((change) => change.kind === 'pr.synced')).toBe(true);
    expect(diffSnapshots(next, { ...next })).toEqual([]);
  });

  it('maps dependency list changes to pr.dependency_changed', () => {
    const previous = baseSnapshot();
    const next = baseSnapshot({
      dependencies: [
        {
          kind: 'merge_after',
          to: 'acme/other#2',
          source: 'body_marker',
          status: 'open',
        },
      ],
    });
    const changes = diffSnapshots(previous, next);
    expect(changes).toEqual([{ kind: 'pr.dependency_changed', group: 'dependencies' }]);
  });
});
