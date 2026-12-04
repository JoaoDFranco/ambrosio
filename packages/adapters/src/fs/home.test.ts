// SPDX-License-Identifier: Apache-2.0
import { chmod, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { HOME_DIRS, HOME_DIR_MODE } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { DEFAULT_HOME_DIRNAME, ensureHomeLayout, resolveHomeDir } from './home.js';

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'amb-home-'));
}

describe('ensureHomeLayout', () => {
  it('creates every standard home directory with mode 0700 and is idempotent', async () => {
    const home = await tempHome();
    const first = await ensureHomeLayout(home);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    for (const dir of HOME_DIRS) {
      const dirPath = path.join(home, dir);
      const stat = await lstat(dirPath);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(HOME_DIR_MODE);
    }
    const second = await ensureHomeLayout(home);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.home).toBe(first.value.home);
  });

  it('tightens an existing home directory with mode 0755 to 0700', async () => {
    const home = await tempHome();
    await chmod(home, 0o755);
    const result = await ensureHomeLayout(home);
    expect(result.ok).toBe(true);
    const stat = await lstat(home);
    expect(stat.mode & 0o777).toBe(HOME_DIR_MODE);
  });

  it('returns precondition_failed when a layout entry is a file or symlink and deletes nothing', async () => {
    const fileHome = await tempHome();
    await mkdir(fileHome, { recursive: true });
    const blockedFile = path.join(fileHome, 'packs');
    await writeFile(blockedFile, 'not-a-dir', 'utf8');
    const fileResult = await ensureHomeLayout(fileHome);
    expect(fileResult.ok).toBe(false);
    if (fileResult.ok) {
      return;
    }
    expect(fileResult.error.code).toBe('precondition_failed');
    expect(await readFile(blockedFile, 'utf8')).toBe('not-a-dir');

    const linkHome = await tempHome();
    await mkdir(linkHome, { recursive: true });
    await mkdir(path.join(linkHome, 'packs'));
    const linkTarget = path.join(linkHome, 'link-target');
    await mkdir(linkTarget);
    await symlink(linkTarget, path.join(linkHome, 'runs'), 'dir');
    const linkResult = await ensureHomeLayout(linkHome);
    expect(linkResult.ok).toBe(false);
    if (linkResult.ok) {
      return;
    }
    expect(linkResult.error.code).toBe('precondition_failed');
  });
});

describe('resolveHomeDir', () => {
  it('honours absolute AMBROSIO_HOME and rejects a relative value', () => {
    const absolute = path.join(os.tmpdir(), 'custom-ambrosio');
    const resolved = resolveHomeDir({ AMBROSIO_HOME: absolute }, '/home/me');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value).toBe(absolute);

    const relative = resolveHomeDir({ AMBROSIO_HOME: 'relative/path' }, '/home/me');
    expect(relative.ok).toBe(false);
    if (relative.ok) {
      return;
    }
    expect(relative.error.code).toBe('validation_failed');

    const defaultHome = resolveHomeDir({}, '/home/me');
    expect(defaultHome.ok).toBe(true);
    if (!defaultHome.ok) {
      return;
    }
    expect(defaultHome.value).toBe(path.join('/home/me', DEFAULT_HOME_DIRNAME));
  });
});

describe('HomeLayout path builders', () => {
  it('rejects unsafe run identifiers', async () => {
    const home = await tempHome();
    const layout = await ensureHomeLayout(home);
    expect(layout.ok).toBe(true);
    if (!layout.ok) {
      return;
    }
    const unsafe = layout.value.runDir('../outside');
    expect(unsafe.ok).toBe(false);
  });
});
