// SPDX-License-Identifier: Apache-2.0
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runProcess } from '../system/process.js';

import { Git } from './git.js';
import { GitWorktrees, isPollutingEntry, parsePorcelainV1 } from './worktrees.js';
import { runHardenedGit } from './hardened-git-runner.js';
import { git, makeRepo, makeTempDir, removeDir, writeRepoFile } from './testing/temp-repo.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await removeDir(dir);
  }
});

async function repoWithWorktree(): Promise<{
  readonly repo: string;
  readonly worktree: string;
  readonly worktrees: GitWorktrees;
}> {
  const { dir } = await makeRepo();
  const parent = await makeTempDir();
  cleanup.push(dir, parent);
  const worktree = path.join(parent, 'run-1');
  const worktrees = new GitWorktrees();
  const created = await worktrees.create({
    repoPath: dir,
    path: worktree,
    branch: 'ambrosio/run-1',
    base: 'main',
  });
  expect(created.ok).toBe(true);
  return { repo: dir, worktree, worktrees };
}

describe('Git argument validation', () => {
  it('refuses a malformed SHA before spawning a process', () => {
    const run = vi.fn(runProcess);
    const subject = new Git({ run });
    expect(subject.validateSha('abc').ok).toBe(false);
    expect(subject.validateSha('--upload-pack=evil').ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses an option-like ref before spawning a process', async () => {
    const run = vi.fn(runProcess);
    const subject = new Git({ run });
    const result = await subject.validateRefName('/tmp', '--exec=evil');
    expect(result.ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses refs that git considers malformed', async () => {
    const { dir } = await makeRepo();
    cleanup.push(dir);
    const subject = new Git();
    expect((await subject.validateBranchName(dir, 'bad..name')).ok).toBe(false);
    expect((await subject.validateBranchName(dir, 'feature/ok')).ok).toBe(true);
  });

  it('has no way to push, merge, rebase or amend', async () => {
    const subject = new Git();
    for (const args of [['push'], ['merge', 'x'], ['rebase', 'x'], ['commit', '--amend']]) {
      const result = await subject.exec('/tmp', args);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    }
  });

  it('runs git with prompts, hooks and monitors disabled', async () => {
    const run = vi.fn(runProcess);
    const subject = new Git({ run });
    const { dir } = await makeRepo();
    cleanup.push(dir);
    await subject.exec(dir, ['status']);
    const spec = run.mock.calls[0]?.[0];
    expect(spec?.env?.['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(spec?.env?.['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(spec?.args).toContain('core.hooksPath=/dev/null');
  });
});

describe('GitWorktrees', () => {
  it('creates a worktree on a new branch at the supplied path', async () => {
    const { worktree } = await repoWithWorktree();
    expect((await stat(worktree)).isDirectory()).toBe(true);
    expect(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('ambrosio/run-1');
  });

  it('reports a conflict when the branch exists', async () => {
    const { repo, worktrees } = await repoWithWorktree();
    const parent = await makeTempDir();
    cleanup.push(parent);
    const result = await worktrees.create({
      repoPath: repo,
      path: path.join(parent, 'other'),
      branch: 'ambrosio/run-1',
      base: 'main',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
    }
  });

  it('reports a conflict when the path is taken', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    const result = await worktrees.create({
      repoPath: repo,
      path: worktree,
      branch: 'ambrosio/run-2',
      base: 'main',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
    }
  });

  it('refuses to remove the main checkout', async () => {
    const { repo, worktrees } = await repoWithWorktree();
    const result = await worktrees.remove({ path: repo, branch: 'main' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect((await stat(path.join(repo, '.git'))).isDirectory()).toBe(true);
  });

  it('refuses a path that is not a linked worktree', async () => {
    const { worktrees } = await repoWithWorktree();
    const stray = await makeTempDir();
    cleanup.push(stray);
    const result = await worktrees.remove({ path: stray, branch: 'ambrosio/run-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('refuses to remove a worktree that is not on the named branch', async () => {
    const { worktree, worktrees } = await repoWithWorktree();
    const result = await worktrees.remove({ path: worktree, branch: 'main' });
    expect(result.ok).toBe(false);
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('removes the worktree and deletes its branch', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    const result = await worktrees.remove({ path: worktree, branch: 'ambrosio/run-1' });
    expect(result.ok).toBe(true);
    await expect(stat(worktree)).rejects.toThrow();
    expect(await git(repo, ['branch', '--list', 'ambrosio/run-1'])).toBe('');
  });

  it('reports whether the branch is contained in the main checkout', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    expect(await worktrees.branchMerged({ repoPath: repo, branch: 'ambrosio/run-1' })).toEqual({
      ok: true,
      value: true,
    });
    await writeRepoFile(worktree, 'new.txt', 'x\n');
    await git(worktree, ['add', '--all']);
    await git(worktree, ['commit', '-q', '-m', 'work']);
    expect(await worktrees.branchMerged({ repoPath: repo, branch: 'ambrosio/run-1' })).toEqual({
      ok: true,
      value: false,
    });
  });

  it('lists staged paths', async () => {
    const { worktree, worktrees } = await repoWithWorktree();
    await writeRepoFile(worktree, 'src/staged.ts', 'x\n');
    await git(worktree, ['add', 'src/staged.ts']);
    expect(await worktrees.stagedPaths({ path: worktree })).toEqual({
      ok: true,
      value: ['src/staged.ts'],
    });
  });

  it('reads the configured email, or null when none is set', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    await git(repo, ['config', '--unset', 'user.email']);
    expect(await worktrees.configuredEmail({ path: worktree })).toEqual({ ok: true, value: null });
    await git(worktree, ['config', 'user.email', 'me@example.invalid']);
    expect(await worktrees.configuredEmail({ path: worktree })).toEqual({
      ok: true,
      value: 'me@example.invalid',
    });
  });

  it('validates exclude entries but does not edit the repository exclude file', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    const before = await readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect((await worktrees.addExcludes({ path: worktree, entries: ['*.log'] })).ok).toBe(true);
    expect((await worktrees.addExcludes({ path: worktree, entries: ['*.log'] })).ok).toBe(true);
    const after = await readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(after).toBe(before);
    expect((await worktrees.addExcludes({ path: worktree, entries: ['# no'] })).ok).toBe(false);
  });

  it('accepts run worktrees for hook setup and refuses the main checkout', async () => {
    const { repo, worktree, worktrees } = await repoWithWorktree();
    expect((await worktrees.writeHooks({ path: worktree })).ok).toBe(true);
    expect((await worktrees.writeHooks({ path: repo })).ok).toBe(false);
  });
});

describe('GitWorktrees.porcelainIgnored', () => {
  it('reports run files inside the worktree as polluting', async () => {
    const { worktree, worktrees } = await repoWithWorktree();
    await writeRepoFile(worktree, '.ambrosio/run.json', '{}\n');
    await writeRepoFile(worktree, 'src/fine.ts', 'x\n');
    await writeRepoFile(worktree, '.cursor/rules/x.mdc', 'x\n');
    await writeRepoFile(worktree, 'AGENTS.md', 'x\n');
    const report = await worktrees.porcelainIgnored(worktree);
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    expect([...report.value.polluting].sort()).toEqual([
      '.ambrosio/run.json',
      '.cursor/rules/x.mdc',
      'AGENTS.md',
    ]);
    expect(report.value.entries.some((entry) => entry.path === 'src/fine.ts')).toBe(true);
  });

  it('reports ignored run files too', async () => {
    const { worktree, worktrees } = await repoWithWorktree();
    await writeRepoFile(worktree, '.gitignore', 'harness-mount/\n');
    await writeRepoFile(worktree, 'harness-mount/x', 'x\n');
    const report = await worktrees.porcelainIgnored(worktree);
    expect(report.ok && report.value.polluting).toContain('harness-mount/');
  });

  it('is clean for an untouched worktree', async () => {
    const { worktree, worktrees } = await repoWithWorktree();
    expect(await worktrees.porcelainIgnored(worktree)).toEqual({
      ok: true,
      value: { entries: [], polluting: [] },
    });
  });

  it('returns an error rather than an empty list when git fails', async () => {
    const stray = await makeTempDir();
    cleanup.push(stray);
    const result = await new GitWorktrees().porcelainIgnored(stray);
    expect(result.ok).toBe(false);
  });

  it('classifies tracked agent config as clean but tracked run files as polluting', () => {
    expect(isPollutingEntry({ status: ' M', path: '.cursor/rules.mdc' })).toBe(false);
    expect(isPollutingEntry({ status: ' M', path: '.ambrosio/x' })).toBe(true);
    expect(isPollutingEntry({ status: '!!', path: '.claude/' })).toBe(true);
    expect(isPollutingEntry({ status: '??', path: 'docs/CLAUDE.md' })).toBe(true);
    expect(isPollutingEntry({ status: '??', path: 'src/a.ts' })).toBe(false);
  });

  it('parses rename records with their extra path', () => {
    expect(parsePorcelainV1('R  new.ts\0old.ts\0?? x\0')).toEqual([
      { status: 'R ', path: 'new.ts' },
      { status: '??', path: 'x' },
    ]);
  });
});

describe('runHardenedGit', () => {
  it('never passes inherited GIT_DIR or agent sockets to the child', async () => {
    process.env['GIT_DIR'] = '/nonexistent/.git';
    process.env['SSH_AUTH_SOCK'] = '/tmp/agent.sock';
    try {
      const seen: Record<string, string>[] = [];
      const { dir } = await makeRepo();
      cleanup.push(dir);
      const result = await runHardenedGit({
        cwd: dir,
        args: ['status', '--porcelain'],
        run: (spec) => {
          seen.push({ ...(spec.env ?? {}) });
          return runProcess(spec);
        },
      });
      expect(result.ok && result.value.exitCode).toBe(0);
      expect(seen[0]).not.toHaveProperty('GIT_DIR');
      expect(seen[0]).not.toHaveProperty('SSH_AUTH_SOCK');
      expect(seen[0]?.['GIT_CONFIG_GLOBAL']).toBe('/dev/null');
      expect(seen[0]?.['GIT_OPTIONAL_LOCKS']).toBe('0');
      expect(seen[0]?.['GIT_TERMINAL_PROMPT']).toBe('0');
    } finally {
      delete process.env['GIT_DIR'];
      delete process.env['SSH_AUTH_SOCK'];
    }
  });

  it('does not run a hook from the repository hooks directory', async () => {
    const { dir } = await makeRepo();
    cleanup.push(dir);
    const marker = path.join(dir, 'hook-ran');
    const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
    await mkdir(path.dirname(hook), { recursive: true });
    await writeRepoFile(dir, '.git/hooks/post-checkout', `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(hook, 0o755);
    const result = await runHardenedGit({ cwd: dir, args: ['checkout', '-q', '-b', 'other'] });
    expect(result.ok && result.value.exitCode).toBe(0);
    await expect(stat(marker)).rejects.toThrow();
  });

  it('does not run a filesystem monitor configured in the worktree', async () => {
    const { dir } = await makeRepo();
    cleanup.push(dir);
    const marker = path.join(dir, 'monitor-ran');
    const script = path.join(dir, '..', `monitor-${path.basename(dir)}.sh`);
    await writeRepoFile(dir, '../' + path.basename(script), `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(script, 0o755);
    await git(dir, ['config', 'core.fsmonitor', script]);
    cleanup.push(script);
    const result = await runHardenedGit({ cwd: dir, args: ['status', '--porcelain'] });
    expect(result.ok && result.value.exitCode).toBe(0);
    await expect(stat(marker)).rejects.toThrow();
  });

  it('returns the exit code and stderr instead of throwing', async () => {
    const stray = await makeTempDir();
    cleanup.push(stray);
    const result = await runHardenedGit({ cwd: stray, args: ['status'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exitCode).not.toBe(0);
    }
  });

  it('reports unavailable when git cannot be started', async () => {
    const result = await runHardenedGit({
      cwd: '/tmp',
      args: ['status'],
      run: () =>
        Promise.resolve({
          ok: false,
          error: { code: 'unavailable', message: 'Process executable was not found' },
        }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });
});
