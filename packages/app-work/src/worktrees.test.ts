// SPDX-License-Identifier: Apache-2.0
import { RUN_EXCLUDE_ENTRIES } from '@ambrosio/domain-work';
import type { Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { StoredRun } from './ports/runs';
import { buildRunHarness, type RunHarness } from './testing/harness-fakes';

function makeRun(id: string, overrides: Partial<StoredRun> = {}): StoredRun {
  return {
    id,
    workItemId: 'item-1',
    workflowKey: 'feature-task',
    workflowVersion: '1.0.0',
    planId: null,
    planHash: null,
    status: 'running',
    runner: 'local',
    stepOrder: [],
    workspaceId: '22222222-2222-4222-8222-222222222222',
    ticketKey: 'ABC-1',
    title: 'Add the thing',
    repo: 'acme/app',
    codeRoot: '/work',
    worktreePath: null,
    branch: null,
    harness: 'claude-code',
    timeoutSec: 3600,
    pinnedWatermark: null,
    runDir: null,
    steps: [],
    createdAt: '2026-03-01T09:00:00.000Z',
    updatedAt: '2026-03-01T09:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function code<T>(result: Result<T>): string {
  if (result.ok) {
    throw new Error('expected a failure');
  }
  return result.error.code;
}

async function created(h: RunHarness, run: StoredRun): Promise<{ path: string; branch: string }> {
  h.runs.seed(run);
  return unwrap(await h.worktreeService.create(h.ctx, run));
}

describe('WorktreeService create', () => {
  it('names the branch from the ticket key and a slug of the title', async () => {
    const h = buildRunHarness();
    const result = await created(h, makeRun('run-1'));
    expect(result.branch).toBe('abc-1-add-the-thing');
    expect(result.path).toBe('/work/app-run-1');
    expect(h.worktrees.created).toEqual([
      {
        repoPath: '/work/app',
        path: '/work/app-run-1',
        branch: 'abc-1-add-the-thing',
        base: 'main',
      },
    ]);
    expect(h.locks.all().map((lock) => [lock.branch, lock.runId])).toEqual([
      ['abc-1-add-the-thing', 'run-1'],
    ]);
  });

  it('writes the run exclude entries and the hooks into the new worktree', async () => {
    const h = buildRunHarness();
    const { path } = await created(h, makeRun('run-1'));
    expect(h.worktrees.excludes).toEqual([{ path, entries: RUN_EXCLUDE_ENTRIES }]);
    expect(h.worktrees.hooks).toEqual([path]);
  });

  it('returns conflict for a second run on the same branch and touches nothing for it', async () => {
    const h = buildRunHarness();
    await created(h, makeRun('run-1'));
    const second = makeRun('run-2');
    h.runs.seed(second);
    const result = await h.worktreeService.create(h.ctx, second);
    expect(code(result)).toBe('conflict');
    expect(h.worktrees.created).toHaveLength(1);
    expect(h.worktrees.hooks).toHaveLength(1);
    expect(h.locks.all().map((lock) => lock.runId)).toEqual(['run-1']);
  });

  it('writes no hooks and frees the branch when the worktree cannot be created', async () => {
    const h = buildRunHarness();
    h.worktrees.failCreate = true;
    const run = makeRun('run-1');
    h.runs.seed(run);
    expect(code(await h.worktreeService.create(h.ctx, run))).toBe('external_failed');
    expect(h.worktrees.hooks).toHaveLength(0);
    expect(h.worktrees.excludes).toHaveLength(0);
    expect(h.locks.all()).toHaveLength(0);
  });

  it('rejects a run without a repository', async () => {
    const h = buildRunHarness();
    expect(code(await h.worktreeService.create(h.ctx, makeRun('run-1', { repo: null })))).toBe(
      'validation_failed',
    );
  });
});

describe('WorktreeService cleanup', () => {
  async function withWorktree(
    h: RunHarness,
    overrides: Partial<StoredRun> = {},
  ): Promise<StoredRun> {
    const run = makeRun('run-1');
    const tree = await created(h, run);
    const stored = makeRun('run-1', { worktreePath: tree.path, branch: tree.branch, ...overrides });
    h.runs.seed(stored);
    return stored;
  }

  it('refuses a preview while the branch is unmerged and the run is not abandoned', async () => {
    const h = buildRunHarness();
    const run = await withWorktree(h);
    expect(code(await h.worktreeService.previewCleanup(h.ctx, run.id))).toBe('precondition_failed');
  });

  it('previews cleanup after the branch merged and removes it only with the matching hash', async () => {
    const h = buildRunHarness();
    const run = await withWorktree(h);
    h.worktrees.merged = true;
    const preview = unwrap(await h.worktreeService.previewCleanup(h.ctx, run.id));
    expect(preview.items).toEqual([run.worktreePath, run.branch]);
    expect(preview.requiresConfirmation).toBe(true);

    expect(
      code(await h.worktreeService.clean(h.ctx, run.id, { confirmPlanHash: 'not-the-hash' })),
    ).toBe('precondition_failed');
    expect(h.worktrees.removed).toHaveLength(0);
    expect(h.locks.all()).toHaveLength(1);

    unwrap(await h.worktreeService.clean(h.ctx, run.id, { confirmPlanHash: preview.planHash }));
    expect(h.worktrees.removed).toEqual([{ path: run.worktreePath, branch: run.branch }]);
    expect(h.locks.all()).toHaveLength(0);
  });

  it('allows cleanup of an abandoned run', async () => {
    const h = buildRunHarness();
    const run = await withWorktree(h, { status: 'cancelled' });
    const preview = unwrap(await h.worktreeService.previewCleanup(h.ctx, run.id));
    expect(preview.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the same hash for the same plan', async () => {
    const h = buildRunHarness();
    const run = await withWorktree(h, { status: 'cancelled' });
    const first = unwrap(await h.worktreeService.previewCleanup(h.ctx, run.id));
    const second = unwrap(await h.worktreeService.previewCleanup(h.ctx, run.id));
    expect(first.planHash).toBe(second.planHash);
  });
});

describe('WorktreeService prePushCheck', () => {
  it('fails with validation_failed when run files are staged', async () => {
    const h = buildRunHarness();
    h.runs.seed(makeRun('run-1', { worktreePath: '/work/app-run-1', branch: 'b' }));
    h.worktrees.staged = ['src/a.ts', '.ambrosio/tool-policy.json'];
    expect(code(await h.worktreeService.prePushCheck(h.ctx, 'run-1'))).toBe('validation_failed');
  });

  it('passes when only source files are staged', async () => {
    const h = buildRunHarness();
    h.runs.seed(makeRun('run-1', { worktreePath: '/work/app-run-1', branch: 'b' }));
    h.worktrees.staged = ['src/a.ts'];
    expect(unwrap(await h.worktreeService.prePushCheck(h.ctx, 'run-1'))).toBeUndefined();
  });

  it('does not see runs of another workspace', async () => {
    const h = buildRunHarness();
    h.runs.seed(makeRun('run-1', { workspaceId: 'other', worktreePath: '/w' }));
    expect(code(await h.worktreeService.prePushCheck(h.ctx, 'run-1'))).toBe('not_found');
  });
});
