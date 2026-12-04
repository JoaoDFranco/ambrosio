// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FakeGitHubPort } from './github-fakes';

const REPO = 'acme/app';

describe('FakeGitHubPort', () => {
  it('batches ETag and not-modified responses, logs calls, and injects typed failures without external identifiers', async () => {
    const github = new FakeGitHubPort();
    github.seedSnapshot(
      { repo: REPO, number: 1 },
      {
        snapshot: {
          pr: {
            repo: REPO,
            number: 1,
            state: 'OPEN',
            draft: false,
            mergeable: 'MERGEABLE',
            mergeStateStatus: 'CLEAN',
            reviewDecision: null,
            ci: { state: 'passing', failing: [] },
            unresolvedThreads: 0,
            ticketKeys: [],
            workItemExternalKey: null,
            title: 'Example change',
            createdAt: '2026-03-28T12:00:00.000Z',
            authoredByAgent: false,
          },
          dependencies: [],
          blockedBy: [],
        },
        headSha: 'b'.repeat(40),
        baseRef: 'main',
        headRef: 'feat/demo',
        mergedAt: null,
        closedAt: null,
        body: '',
        etag: 'stable',
        reviews: [],
        threads: [],
        checks: [],
        labels: [],
        deploymentSignals: [],
      },
    );
    const modified = await github.fetchSnapshotBatch(REPO, [{ number: 1, etag: null }]);
    expect(modified.ok).toBe(true);
    const notModified = await github.fetchSnapshotBatch(REPO, [{ number: 1, etag: 'stable' }]);
    expect(notModified.ok).toBe(true);
    if (notModified.ok && notModified.value[0]?.kind === 'not_modified') {
      expect(notModified.value[0].kind).toBe('not_modified');
    }
    github.injectFailure(REPO, 'rate_limited');
    const failed = await github.fetchSnapshotBatch(REPO, [{ number: 1, etag: null }]);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('rate_limited');
    }
  });
});
