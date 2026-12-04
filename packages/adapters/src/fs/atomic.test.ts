// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { HOME_FILE_MODE } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { writeFileAtomic, writeJsonAtomic } from './atomic.js';

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'amb-atomic-'));
}

describe('writeFileAtomic', () => {
  it('replaces content and leaves the file with mode 0600', async () => {
    const dir = await tempDir();
    const target = path.join(dir, 'data.txt');
    await writeFile(target, 'before', { mode: 0o644 });
    const result = await writeFileAtomic(target, 'after');
    expect(result.ok).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('after');
    const fileStat = await stat(target);
    expect(fileStat.mode & 0o777).toBe(HOME_FILE_MODE);
  });

  it('leaves the previous content intact and no temp file when the write fails', async () => {
    const dir = await tempDir();
    const target = path.join(dir, 'blocker');
    await import('node:fs/promises').then((fs) =>
      fs.mkdir(target, { recursive: true, mode: 0o700 }),
    );
    await writeFile(path.join(target, 'inside.txt'), 'keep-me', 'utf8');
    const result = await writeFileAtomic(target, 'lost');
    expect(result.ok).toBe(false);
    expect(await readFile(path.join(target, 'inside.txt'), 'utf8')).toBe('keep-me');
    const siblings = await readdir(dir);
    expect(siblings.every((name) => !name.includes('.tmp'))).toBe(true);
  });
});

describe('writeJsonAtomic', () => {
  it('output parses back to the same value', async () => {
    const dir = await tempDir();
    const target = path.join(dir, 'data.json');
    const payload = { ok: true, count: 2 };
    const result = await writeJsonAtomic(target, payload);
    expect(result.ok).toBe(true);
    const text = await readFile(target, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(payload);
  });
});
