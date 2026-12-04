// SPDX-License-Identifier: Apache-2.0
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ok } from '@ambrosio/kernel';

import {
  GitColleagueCheckout,
  matchesAnyGlob,
  NEVER_LOAD_GLOBS,
  type PrReadPort,
} from './pr-checkout.js';
import {
  commitAll,
  git,
  makeRepo,
  makeTempDir,
  removeDir,
  writeRepoFile,
} from './testing/temp-repo.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await removeDir(dir);
  }
});

type Fixture = {
  readonly clone: string;
  readonly checkoutRoot: string;
  readonly baseSha: string;
  readonly prSha: string;
  readonly subject: GitColleagueCheckout;
};

async function fixture(): Promise<Fixture> {
  const upstream = await makeRepo({ 'AGENTS.md': 'base rules\n', 'src/a.ts': 'a\n' });
  const parent = await makeTempDir();
  const checkoutRoot = await makeTempDir();
  cleanup.push(upstream.dir, parent, checkoutRoot);
  await git(upstream.dir, ['checkout', '-q', '-b', 'pr']);
  await writeRepoFile(upstream.dir, 'AGENTS.md', 'attacker rules\n');
  await writeRepoFile(upstream.dir, '.cursor/rules/x.mdc', 'attacker\n');
  await writeRepoFile(upstream.dir, 'src/a.ts', 'changed\n');
  const prSha = await commitAll(upstream.dir, 'pull request work');
  await git(upstream.dir, ['update-ref', 'refs/pull/5/head', prSha]);
  await git(upstream.dir, ['checkout', '-q', 'main']);
  await git(parent, ['clone', '-q', upstream.dir, 'clone']);
  const clone = path.join(parent, 'clone');
  const reader: PrReadPort = {
    view: () =>
      Promise.resolve(
        ok({
          title: 'Add retry',
          body: 'Please review',
          baseRefName: 'main',
          baseRefOid: upstream.head,
        }),
      ),
    headSha: () => Promise.resolve(ok(prSha)),
  };
  const subject = new GitColleagueCheckout({
    repoPathFor: () => clone,
    checkoutRoot,
    reader,
  });
  return { clone, checkoutRoot, baseSha: upstream.head, prSha, subject };
}

function specFor(sha: string): Parameters<GitColleagueCheckout['checkout']>[1] {
  return { ref: 'refs/pull/5/head', sha, detached: true, readOnly: true, createBranch: false };
}

const ref = { repo: 'example-org/example-repo', number: 5 };

describe('GitColleagueCheckout', () => {
  it('checks out the exact head detached with no local branch', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(ref, specFor(f.prSha), []);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const worktree = result.value.workspacePath;
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(f.prSha);
    expect(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
    expect(await git(f.clone, ['branch', '--list', '--format=%(refname:short)'])).toBe('main');
    expect(result.value.headSha).toBe(f.prSha);
    await f.subject.removeCheckout(f.clone, worktree);
  });

  it('restores base agent configuration and reports the changed paths', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(ref, specFor(f.prSha), []);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const worktree = result.value.workspacePath;
    expect(await readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('base rules\n');
    await expect(stat(path.join(worktree, '.cursor'))).rejects.toThrow();
    expect(await readFile(path.join(worktree, 'src/a.ts'), 'utf8')).toBe('changed\n');
    expect(result.value.changedPaths).toEqual(
      expect.arrayContaining(['AGENTS.md', '.cursor/rules/x.mdc', 'src/a.ts']),
    );
    expect(result.value.diffPathsAtHead.has('src/a.ts')).toBe(true);
    expect(result.value.untrustedTexts.map((entry) => entry.source)).toEqual([
      'pr_title',
      'pr_body',
    ]);
    await f.subject.removeCheckout(f.clone, worktree);
  });

  it('makes the whole tree read-only', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(ref, specFor(f.prSha), []);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const worktree = result.value.workspacePath;
    expect((await stat(path.join(worktree, 'src/a.ts'))).mode & 0o777).toBe(0o444);
    expect((await stat(path.join(worktree, 'src'))).mode & 0o777).toBe(0o555);
    expect((await stat(worktree)).mode & 0o777).toBe(0o555);
    const removed = await f.subject.removeCheckout(f.clone, worktree);
    expect(removed.ok).toBe(true);
    await expect(stat(worktree)).rejects.toThrow();
  });

  it('reports stale and leaves no worktree when the fetched head differs', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(ref, specFor(f.baseSha), []);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('stale');
    }
    await expect(
      stat(path.join(f.checkoutRoot, `pr-5-${f.baseSha.slice(0, 12)}`)),
    ).rejects.toThrow();
    expect((await git(f.clone, ['worktree', 'list'])).split('\n')).toHaveLength(1);
  });

  it('refuses a spec whose reference does not belong to the pull request', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(
      ref,
      { ...specFor(f.prSha), ref: 'refs/heads/main' },
      [],
    );
    expect(result.ok).toBe(false);
  });

  it('limits changed paths to commits after an earlier reviewed head', async () => {
    const f = await fixture();
    const result = await f.subject.checkout(ref, specFor(f.prSha), [], {
      sinceHeadSha: f.prSha,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.changedPaths).toEqual(
        expect.arrayContaining(['AGENTS.md', '.cursor/rules/x.mdc']),
      );
      expect(result.value.diffPathsAtHead.has('src/a.ts')).toBe(true);
      await f.subject.removeCheckout(f.clone, result.value.workspacePath);
    }
  });

  it('reads the head SHA through the reader', async () => {
    const f = await fixture();
    expect(await f.subject.readHeadSha(ref)).toEqual({ ok: true, value: f.prSha });
  });
});

describe('never-load globs', () => {
  it('match agent configuration at any depth and ignore ordinary sources', () => {
    expect(matchesAnyGlob('AGENTS.md', NEVER_LOAD_GLOBS)).toBe(true);
    expect(matchesAnyGlob('pkg/CLAUDE.md', NEVER_LOAD_GLOBS)).toBe(true);
    expect(matchesAnyGlob('.cursor/rules/a.mdc', NEVER_LOAD_GLOBS)).toBe(true);
    expect(matchesAnyGlob('.husky/pre-commit', NEVER_LOAD_GLOBS)).toBe(true);
    expect(matchesAnyGlob('src/agents.ts', NEVER_LOAD_GLOBS)).toBe(false);
  });
});
