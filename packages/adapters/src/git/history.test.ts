// SPDX-License-Identifier: Apache-2.0
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GitHistory, parseNameStatus, type RevertCommit } from './history.js';
import { commitAll, git, makeRepo, removeDir, writeRepoFile } from './testing/temp-repo.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await removeDir(dir);
  }
});

describe('GitHistory.diffNameStatus', () => {
  it('reports renames with their old path and similarity', async () => {
    const content = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const { dir, head } = await makeRepo({
      'src/old.ts': content,
      'keep.ts': 'k\n',
      'gone.ts': 'g\n',
    });
    cleanup.push(dir);
    await rename(path.join(dir, 'src/old.ts'), path.join(dir, 'src/new.ts'));
    await rm(path.join(dir, 'gone.ts'));
    await writeRepoFile(dir, 'added.ts', 'a\n');
    await writeRepoFile(dir, 'keep.ts', 'changed\n');
    const next = await commitAll(dir, 'reshuffle');
    const result = await new GitHistory().diffNameStatus(dir, head, next);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const byPath = new Map(result.value.map((entry) => [entry.path, entry] as const));
    expect(byPath.get('src/new.ts')).toMatchObject({ kind: 'renamed', oldPath: 'src/old.ts' });
    expect(byPath.get('src/new.ts')?.similarity).toBeGreaterThanOrEqual(90);
    expect(byPath.get('gone.ts')?.kind).toBe('deleted');
    expect(byPath.get('added.ts')?.kind).toBe('added');
    expect(byPath.get('keep.ts')?.kind).toBe('modified');
  });

  it('parses NUL separated records and rejects unknown codes', () => {
    expect(parseNameStatus('R087\0a.ts\0b.ts\0M\0c.ts\0')).toEqual({
      ok: true,
      value: [
        { kind: 'renamed', path: 'b.ts', oldPath: 'a.ts', similarity: 87 },
        { kind: 'modified', path: 'c.ts' },
      ],
    });
    expect(parseNameStatus('Z\0x\0').ok).toBe(false);
  });

  it('refuses an option-like revision', async () => {
    const { dir } = await makeRepo();
    cleanup.push(dir);
    const result = await new GitHistory().diffNameStatus(dir, '--output=/tmp/x', 'HEAD');
    expect(result.ok).toBe(false);
  });
});

describe('GitHistory.blobSha', () => {
  it('returns the blob SHA of a file at a commit', async () => {
    const { dir, head } = await makeRepo({ 'a.txt': 'hello\n' });
    cleanup.push(dir);
    const expected = await git(dir, ['rev-parse', `${head}:a.txt`]);
    expect(await new GitHistory().blobSha(dir, head, 'a.txt')).toEqual({
      ok: true,
      value: expected,
    });
  });

  it('reports not_found when the commit has no such file', async () => {
    const { dir, head } = await makeRepo();
    cleanup.push(dir);
    const result = await new GitHistory().blobSha(dir, head, 'missing.txt');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });

  it('refuses traversal paths and malformed SHAs', async () => {
    const { dir, head } = await makeRepo();
    cleanup.push(dir);
    const history = new GitHistory();
    expect((await history.blobSha(dir, head, '../etc/passwd')).ok).toBe(false);
    expect((await history.blobSha(dir, 'HEAD', 'README.md')).ok).toBe(false);
  });
});

describe('GitHistory.findReverts', () => {
  it('finds a commit that reverts the merge commit and exposes no author fields', async () => {
    const { dir, head } = await makeRepo({ 'a.txt': 'one\n' });
    cleanup.push(dir);
    await writeRepoFile(dir, 'a.txt', 'two\n');
    const merged = await commitAll(dir, 'change a');
    await git(dir, ['revert', '--no-edit', merged]);
    const tip = await git(dir, ['rev-parse', 'HEAD']);
    const result = await new GitHistory().findReverts(dir, merged, tip);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toHaveLength(1);
    const revert: RevertCommit = result.value[0] as RevertCommit;
    expect(revert.sha).toBe(tip);
    expect(revert.subject).toContain('Revert');
    expect(Object.keys(revert).sort()).toEqual(['date', 'sha', 'subject']);
    expect(head).not.toBe(tip);
  });

  it('returns nothing when no later commit reverts it', async () => {
    const { dir } = await makeRepo({ 'a.txt': 'one\n' });
    cleanup.push(dir);
    await writeRepoFile(dir, 'a.txt', 'two\n');
    const merged = await commitAll(dir, 'change a');
    await writeRepoFile(dir, 'b.txt', 'b\n');
    const tip = await commitAll(dir, 'unrelated');
    expect(await new GitHistory().findReverts(dir, merged, tip)).toEqual({ ok: true, value: [] });
  });
});
