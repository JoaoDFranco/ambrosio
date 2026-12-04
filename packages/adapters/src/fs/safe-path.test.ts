// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isInside, resolveInside, safeSegment } from './safe-path.js';

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'amb-safe-'));
}

describe('safeSegment', () => {
  it('rejects empty, dot, dot-dot, separators and over-long names', () => {
    for (const value of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
      const result = safeSegment(value);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
    }
    const longName = 'a'.repeat(256);
    const longResult = safeSegment(longName);
    expect(longResult.ok).toBe(false);
  });
});

describe('resolveInside', () => {
  it('rejects parent traversal, absolute paths and NUL bytes', async () => {
    const root = await tempRoot();
    const traversal = await resolveInside(root, '../etc/passwd');
    expect(traversal.ok).toBe(false);
    if (traversal.ok) {
      return;
    }
    expect(['forbidden', 'validation_failed']).toContain(traversal.error.code);

    const absolute = await resolveInside(root, path.join(root, 'child'));
    expect(absolute.ok).toBe(false);

    const nul = await resolveInside(root, 'safe\0name');
    expect(nul.ok).toBe(false);
  });

  it('rejects a symlink inside root that points outside root', async () => {
    const root = await tempRoot();
    const outside = await tempRoot();
    await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');
    await symlink(outside, path.join(root, 'escape'), 'dir');
    const result = await resolveInside(root, 'escape/secret.txt');
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    await rm(outside, { recursive: true, force: true });
  });
});

describe('isInside', () => {
  it('does not treat a sibling directory that shares the root prefix as inside', () => {
    const root = path.join(os.tmpdir(), 'user', '.ambrosio');
    const sibling = path.join(os.tmpdir(), 'user', '.ambrosio-evil');
    expect(isInside(root, root)).toBe(true);
    expect(isInside(root, path.join(root, 'packs'))).toBe(true);
    expect(isInside(root, sibling)).toBe(false);
  });
});

describe('resolveInside success', () => {
  it('returns an absolute path under the root', async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, 'nested'));
    await writeFile(path.join(root, 'nested', 'file.txt'), 'ok', 'utf8');
    const resolved = await resolveInside(root, 'nested/file.txt');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(path.isAbsolute(resolved.value)).toBe(true);
    expect(await readFile(resolved.value, 'utf8')).toBe('ok');
  });
});
