// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  findStagedRunFiles,
  MAX_BRANCH_SLUG_LENGTH,
  planWorktreeCleanup,
  runBranchName,
  runWorktreePath,
  validateStagedPathsForPush,
} from './worktree';

describe('runWorktreePath', () => {
  it('returns a sibling worktree path and rejects traversal in repository or run id', () => {
    expect(runWorktreePath('/Users/me/src', 'acme-frontend', 'run-7')).toEqual({
      ok: true,
      value: '/Users/me/src/acme-frontend-run-7',
    });
    expect(runWorktreePath('/Users/me/src/', 'repo', 'abc')).toEqual({
      ok: true,
      value: '/Users/me/src/repo-abc',
    });
    expect(runWorktreePath('/code', '', 'run')).toMatchObject({ ok: false });
    expect(runWorktreePath('/code', 'repo', '')).toMatchObject({ ok: false });
    expect(runWorktreePath('/code', '../evil', 'run')).toMatchObject({ ok: false });
    expect(runWorktreePath('/code', 'repo', '../escape')).toMatchObject({ ok: false });
    expect(runWorktreePath('/code', 'repo/sub', 'run')).toMatchObject({ ok: false });
  });
});

describe('runBranchName', () => {
  it('builds a lower-case branch from the ticket key and title slug', () => {
    expect(runBranchName('DEMO-1234', 'Add queue limits')).toBe('demo-1234-add-queue-limits');
    const longTitle = 'x'.repeat(MAX_BRANCH_SLUG_LENGTH + 20);
    const branch = runBranchName('DEMO-5678', longTitle);
    expect(branch.startsWith('demo-5678-')).toBe(true);
    expect(branch.length).toBeLessThanOrEqual('demo-5678-'.length + MAX_BRANCH_SLUG_LENGTH);
  });
});

describe('staged run files and cleanup', () => {
  it('flags staged run metadata and hook overrides for pre-push', () => {
    const staged = ['src/a.ts', '.ambrosio/context/step/prompt.md', '.cursor/hooks.json'];
    expect(findStagedRunFiles(staged)).toEqual([
      '.ambrosio/context/step/prompt.md',
      '.cursor/hooks.json',
    ]);
    expect(validateStagedPathsForPush(staged)).toMatchObject({ ok: false });
    expect(validateStagedPathsForPush(['src/a.ts'])).toMatchObject({ ok: true });
  });

  it('lists worktree and branch for cleanup with confirmation after merge or abandonment', () => {
    const worktree = { path: '/work/repo-run-1', branch: 'amb-1-feature' };
    expect(planWorktreeCleanup(worktree, 'running')).toMatchObject({ ok: false });
    const merged = planWorktreeCleanup(worktree, 'done');
    expect(merged).toEqual({
      ok: true,
      value: {
        items: ['/work/repo-run-1', 'amb-1-feature'],
        requiresConfirmation: true,
      },
    });
    expect(planWorktreeCleanup(worktree, 'abandoned')).toMatchObject({ ok: true });
  });
});
