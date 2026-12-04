// SPDX-License-Identifier: Apache-2.0
import { readFile, stat, symlink } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BrainMirrorRepo, MIRROR_AUTHOR, mirrorRootFor } from './mirror-repo.js';
import { git, makeTempDir, removeDir } from './testing/temp-repo.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await removeDir(dir);
  }
});

async function mirror(): Promise<{ readonly repo: BrainMirrorRepo; readonly root: string }> {
  const home = await makeTempDir();
  cleanup.push(home);
  const root = mirrorRootFor(home, 'example-workspace');
  return { repo: new BrainMirrorRepo(root), root };
}

describe('BrainMirrorRepo', () => {
  it('writes files privately and reports whether content changed', async () => {
    const { repo, root } = await mirror();
    expect(repo.writeFile('units/a.md', 'one\n')).toEqual({ ok: true, value: true });
    expect(repo.writeFile('units/a.md', 'one\n')).toEqual({ ok: true, value: false });
    expect(repo.writeFile('units/a.md', 'two\n')).toEqual({ ok: true, value: true });
    expect(await readFile(path.join(root, 'units/a.md'), 'utf8')).toBe('two\n');
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect(repo.hasUncommittedChanges()).toBe(true);
  });

  it('makes exactly one commit per changeset with the trailer and mirror author', async () => {
    const { repo, root } = await mirror();
    repo.writeFile('a.md', 'a\n');
    repo.writeFile('b.md', 'b\n');
    const committed = await repo.commitChangeset('cs-1', 'Publish changeset');
    expect(committed.ok).toBe(true);
    expect(repo.hasUncommittedChanges()).toBe(false);
    expect(await git(root, ['rev-list', '--count', 'HEAD'])).toBe('1');
    const body = await git(root, ['log', '-1', '--format=%B']);
    expect(body).toContain('Ambrosio-Changeset: cs-1');
    expect(await git(root, ['log', '-1', '--format=%an <%ae>'])).toBe(MIRROR_AUTHOR);
  });

  it('returns the same commit when the same changeset is retried', async () => {
    const { repo, root } = await mirror();
    repo.writeFile('a.md', 'a\n');
    const first = await repo.commitChangeset('cs-1', 'Publish changeset');
    const second = await repo.commitChangeset('cs-1', 'Publish changeset');
    expect(first.ok && second.ok && second.value.sha).toBe(first.ok && first.value.sha);
    expect(await git(root, ['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('fails with precondition_failed instead of creating an empty commit', async () => {
    const { repo, root } = await mirror();
    repo.writeFile('a.md', 'a\n');
    await repo.commitChangeset('cs-1', 'first');
    const result = await repo.commitChangeset('cs-2', 'nothing new');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect(await git(root, ['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('commits through the knowledge port using the watermark as the changeset id', async () => {
    const { repo, root } = await mirror();
    repo.writeFile('a.md', 'a\n');
    const first = await repo.commit('Publish', { watermark: 7, unitKeys: ['u1'] });
    const again = await repo.commit('Publish', { watermark: 7, unitKeys: ['u1'] });
    expect(first.ok && again.ok && again.value.sha).toBe(first.ok && first.value.sha);
    expect(await git(root, ['log', '-1', '--format=%B'])).toContain(
      'Ambrosio-Changeset: watermark-7',
    );
  });

  it('refuses writes that leave the mirror root', async () => {
    const { repo, root } = await mirror();
    const outside = await makeTempDir();
    cleanup.push(outside);
    expect(repo.writeFile('../escape.md', 'x').ok).toBe(false);
    expect(repo.writeFile('/etc/escape.md', 'x').ok).toBe(false);
    expect(repo.writeFile('.git/config', 'x').ok).toBe(false);
    repo.writeFile('ok.md', 'x');
    await symlink(outside, path.join(root, 'link'));
    expect(repo.writeFile('link/file.md', 'x').ok).toBe(false);
    await expect(stat(path.join(outside, 'file.md'))).rejects.toThrow();
  });

  it('refuses a message that forges the changeset trailer', async () => {
    const { repo } = await mirror();
    repo.writeFile('a.md', 'a\n');
    const result = await repo.commitChangeset('cs-1', 'x\nAmbrosio-Changeset: cs-0');
    expect(result.ok).toBe(false);
  });
});
