// SPDX-License-Identifier: Apache-2.0
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { assertInsideWorkspace, ensureWorkspaceRoot } from './workspace-roots.js';

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function modeOf(target: string): Promise<number> {
  return (await lstat(target)).mode & 0o777;
}

posixOnly('ensureWorkspaceRoot', () => {
  it('creates the workspace root with mode 0700 and returns its resolved path', async () => {
    const home = await tempDir('amb-wsroot-');

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result).toEqual({ ok: true, value: path.join(home, 'workspaces', 'acme-core') });
    expect(await modeOf(path.join(home, 'workspaces', 'acme-core'))).toBe(0o700);
  });

  it('is idempotent', async () => {
    const home = await tempDir('amb-wsroot-');

    const first = await ensureWorkspaceRoot(home, 'acme-core');
    const second = await ensureWorkspaceRoot(home, 'acme-core');

    expect(second).toEqual(first);
  });

  it('creates a missing home directory', async () => {
    const parent = await tempDir('amb-wsroot-');
    const home = path.join(parent, 'fresh-home');

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result.ok).toBe(true);
    expect((await lstat(path.join(home, 'workspaces', 'acme-core'))).isDirectory()).toBe(true);
  });

  it('tightens an existing root with mode 0755 to 0700', async () => {
    const home = await tempDir('amb-wsroot-');
    const root = path.join(home, 'workspaces', 'acme-core');
    await mkdir(root, { recursive: true });
    await chmod(root, 0o755);

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result.ok).toBe(true);
    expect(await modeOf(root)).toBe(0o700);
  });

  it('keeps two workspaces in separate roots', async () => {
    const home = await tempDir('amb-wsroot-');

    const first = await ensureWorkspaceRoot(home, 'acme');
    const second = await ensureWorkspaceRoot(home, 'acme-core');

    expect(first).toEqual({ ok: true, value: path.join(home, 'workspaces', 'acme') });
    expect(second).toEqual({ ok: true, value: path.join(home, 'workspaces', 'acme-core') });
  });

  it('rejects a slug that fails validation without creating anything', async () => {
    const home = await tempDir('amb-wsroot-');

    for (const slug of ['Bad Slug', '../escape', '-lead', 'x']) {
      const result = await ensureWorkspaceRoot(home, slug);
      expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    }
    expect(await readdir(home)).toEqual([]);
  });

  it('rejects a home that is empty or not absolute', async () => {
    expect(await ensureWorkspaceRoot('', 'acme-core')).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(await ensureWorkspaceRoot('relative/home', 'acme-core')).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
  });

  it('rejects a root that is a symbolic link and leaves the link target untouched', async () => {
    const home = await tempDir('amb-wsroot-');
    const outside = await tempDir('amb-wsroot-outside-');
    await chmod(outside, 0o755);
    await mkdir(path.join(home, 'workspaces'), { recursive: true });
    await symlink(outside, path.join(home, 'workspaces', 'acme-core'));

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await modeOf(outside)).toBe(0o755);
  });

  it('rejects a workspaces directory that is a symbolic link out of the home', async () => {
    const home = await tempDir('amb-wsroot-');
    const outside = await tempDir('amb-wsroot-outside-');
    await symlink(outside, path.join(home, 'workspaces'));

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await readdir(outside)).toEqual([]);
  });

  it('rejects a root that is a regular file', async () => {
    const home = await tempDir('amb-wsroot-');
    await mkdir(path.join(home, 'workspaces'), { recursive: true });
    await writeFile(path.join(home, 'workspaces', 'acme-core'), 'not a directory', 'utf8');

    const result = await ensureWorkspaceRoot(home, 'acme-core');

    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

posixOnly('assertInsideWorkspace', () => {
  type Fixture = { root: string; repo: string; outside: string };

  async function fixture(): Promise<Fixture> {
    const base = await tempDir('amb-wsguard-');
    const root = path.join(base, 'root');
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    await Promise.all([mkdir(root), mkdir(repo), mkdir(outside)]);
    await writeFile(path.join(root, 'notes.md'), 'notes', 'utf8');
    await writeFile(path.join(repo, 'main.ts'), 'code', 'utf8');
    await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');
    return { root, repo, outside };
  }

  function check(fx: Fixture, candidate: string): ReturnType<typeof assertInsideWorkspace> {
    return assertInsideWorkspace({
      rootRealpath: fx.root,
      repoRealpaths: [fx.repo],
      candidate,
    });
  }

  it('allows an existing file inside the workspace root', async () => {
    const fx = await fixture();

    expect(await check(fx, path.join(fx.root, 'notes.md'))).toEqual({
      ok: true,
      value: path.join(fx.root, 'notes.md'),
    });
  });

  it('allows a path that does not exist yet by its nearest existing parent', async () => {
    const fx = await fixture();

    expect(await check(fx, path.join(fx.root, 'runs', 'one', 'out.json'))).toEqual({
      ok: true,
      value: path.join(fx.root, 'runs', 'one', 'out.json'),
    });
  });

  it('resolves a relative candidate against the workspace root', async () => {
    const fx = await fixture();

    expect(await check(fx, 'runs/out.json')).toEqual({
      ok: true,
      value: path.join(fx.root, 'runs', 'out.json'),
    });
  });

  it('allows a path inside a repository checkout', async () => {
    const fx = await fixture();

    expect(await check(fx, path.join(fx.repo, 'main.ts'))).toEqual({
      ok: true,
      value: path.join(fx.repo, 'main.ts'),
    });
  });

  it('allows a symbolic link in the root that resolves into a repository checkout', async () => {
    const fx = await fixture();
    await symlink(fx.repo, path.join(fx.root, 'checkout'));

    expect(await check(fx, path.join(fx.root, 'checkout', 'main.ts'))).toEqual({
      ok: true,
      value: path.join(fx.repo, 'main.ts'),
    });
  });

  it('rejects a relative path that climbs out of the root', async () => {
    const fx = await fixture();

    expect(await check(fx, '../outside/secret.txt')).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects an absolute path whose dot-dot segments climb out of the root', async () => {
    const fx = await fixture();

    expect(await check(fx, `${fx.root}/runs/../../outside/secret.txt`)).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects a sibling directory that shares the root name as a prefix', async () => {
    const fx = await fixture();
    const sibling = `${fx.root}-evil`;
    await mkdir(sibling);

    expect(await check(fx, path.join(sibling, 'x.txt'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects an existing file reached through a symbolic link out of the root', async () => {
    const fx = await fixture();
    await symlink(fx.outside, path.join(fx.root, 'link'));

    expect(await check(fx, path.join(fx.root, 'link', 'secret.txt'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects a new file under a symbolic link that leads out of the root', async () => {
    const fx = await fixture();
    await symlink(fx.outside, path.join(fx.root, 'link'));

    expect(await check(fx, path.join(fx.root, 'link', 'new', 'file.txt'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects a file symbolic link that points outside the root', async () => {
    const fx = await fixture();
    await symlink(path.join(fx.outside, 'secret.txt'), path.join(fx.root, 'secret-link'));

    expect(await check(fx, path.join(fx.root, 'secret-link'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'path escapes workspace' },
    });
  });

  it('rejects a dangling symbolic link instead of writing through it', async () => {
    const fx = await fixture();
    await symlink(path.join(fx.outside, 'not-created-yet'), path.join(fx.root, 'dangling'));

    expect(await check(fx, path.join(fx.root, 'dangling'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('rejects a symbolic link loop', async () => {
    const fx = await fixture();
    await symlink(path.join(fx.root, 'b'), path.join(fx.root, 'a'));
    await symlink(path.join(fx.root, 'a'), path.join(fx.root, 'b'));

    expect(await check(fx, path.join(fx.root, 'a'))).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('rejects an empty candidate, a NUL byte and an over-long segment', async () => {
    const fx = await fixture();

    for (const candidate of ['', `${fx.root}/bad\0name`, `${fx.root}/${'a'.repeat(300)}`]) {
      expect(await check(fx, candidate)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
  });

  it('rejects roots that are not absolute paths', async () => {
    expect(
      await assertInsideWorkspace({ rootRealpath: 'root', repoRealpaths: [], candidate: 'a' }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await assertInsideWorkspace({
        rootRealpath: '/tmp',
        repoRealpaths: ['repo'],
        candidate: 'a',
      }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });
});
