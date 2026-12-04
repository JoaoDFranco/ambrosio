// SPDX-License-Identifier: Apache-2.0
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ok, sha256Hex, type Clock, type Result } from '@ambrosio/kernel';
import type { EcosystemScanItem } from '@ambrosio/domain-platform';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { FsEcosystemBackup, FsEcosystemMover } from './ecosystem-mover.js';

const exdev = vi.hoisted(() => ({ active: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal<Record<string, unknown>>()) as unknown as typeof FsPromises;
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (exdev.active && !from.endsWith('.tmp')) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      }
      return actual.rename(from, to);
    },
  };
});

afterEach(() => {
  exdev.active = false;
});

const DATE = '2026-01-15';
const CTX = { actor: 'tester', workspaceId: 'ws', requestId: 'req' };

class FixedClock implements Clock {
  now(): Date {
    return new Date('2026-01-15T12:00:00.000Z');
  }
}

type Fixture = {
  home: string;
  ambrosioHome: string;
  codeRoot: string;
  archiveDir: string;
  mover: FsEcosystemMover;
};

function gitReporting(
  tracked: ReadonlySet<string>,
): (spec: ProcessSpec) => Promise<Result<ProcessResult>> {
  return (spec) => {
    const file = spec.args[spec.args.length - 1] ?? '';
    const exitCode = tracked.has(path.join(spec.cwd, file)) ? 0 : 1;
    return Promise.resolve(ok({ exitCode, stdout: '', stderr: '', durationMs: 1 }));
  };
}

async function fixture(tracked: ReadonlySet<string> = new Set()): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'amb-mover-'));
  const home = path.join(root, 'home');
  const codeRoot = path.join(root, 'code');
  const ambrosioHome = path.join(home, '.ambrosio');
  await mkdir(path.join(home, '.cursor', 'skills', 'alpha'), { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  await mkdir(ambrosioHome, { recursive: true });
  const archiveDir = path.join(ambrosioHome, 'workspaces', 'acme', 'archive', DATE);
  const mover = new FsEcosystemMover({
    homeDir: home,
    ambrosioHome,
    workspaceSlug: 'acme',
    codeRoots: [codeRoot],
    runProcess: gitReporting(tracked),
  });
  return { home, ambrosioHome, codeRoot, archiveDir, mover };
}

describe('FsEcosystemMover', () => {
  it('moves files under the dated workspace archive and restores them byte for byte with their mode', async () => {
    const { home, archiveDir, mover } = await fixture();
    const first = path.join(home, '.cursor', 'skills', 'alpha', 'SKILL.md');
    const second = path.join(home, '.cursor', 'skills', 'alpha', 'run.sh');
    await writeFile(first, '# Alpha\nbody\n');
    await writeFile(second, '#!/bin/sh\necho hi\n');
    await chmod(second, 0o750);

    const archivedFirst = path.join(archiveDir, '.cursor/skills/alpha/SKILL.md');
    const archivedSecond = path.join(archiveDir, '.cursor/skills/alpha/run.sh');
    expect(await mover.move(first, archivedFirst)).toEqual({ ok: true });
    expect(await mover.move(second, archivedSecond)).toEqual({ ok: true });
    await expect(stat(first)).rejects.toThrow();

    const manifest = JSON.parse(await readFile(path.join(archiveDir, 'manifest.json'), 'utf8')) as {
      originalPath: string;
      archivedPath: string;
      sha256: string;
      mode: number;
    }[];
    expect(manifest.map((row) => row.archivedPath)).toEqual([archivedFirst, archivedSecond]);
    expect(manifest[0]?.sha256).toBe(sha256Hex(Buffer.from('# Alpha\nbody\n')));
    expect(manifest[1]?.mode).toBe(0o750);
    expect((await stat(archiveDir)).mode & 0o777).toBe(0o700);

    expect(await mover.restore(archivedFirst, first)).toEqual({ ok: true });
    expect(await mover.restore(archivedSecond, second)).toEqual({ ok: true });
    expect(await readFile(first, 'utf8')).toBe('# Alpha\nbody\n');
    expect(await readFile(second, 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect((await stat(second)).mode & 0o777).toBe(0o750);
  });

  it('refuses a destination outside the dated workspace archive', async () => {
    const { home, ambrosioHome, mover } = await fixture();
    const file = path.join(home, '.cursor', 'rule.md');
    await writeFile(file, 'rule');
    for (const target of [
      path.join(home, 'elsewhere', 'rule.md'),
      path.join(ambrosioHome, 'workspaces', 'acme', 'archive', 'not-a-date', 'rule.md'),
      path.join(ambrosioHome, 'workspaces', 'acme', 'archive', DATE, '..', '..', 'escape.md'),
      path.join(ambrosioHome, 'workspaces', 'other', 'archive', DATE, 'rule.md'),
    ]) {
      expect(await mover.move(file, target)).toEqual({ ok: false, errorMessage: 'forbidden' });
    }
    expect(await readFile(file, 'utf8')).toBe('rule');
  });

  it('refuses a repository-owned item and a source outside the allowed roots', async () => {
    const { home, codeRoot, archiveDir, mover: unused } = await fixture();
    void unused;
    const repoFile = path.join(codeRoot, 'service', 'AGENTS.md');
    await mkdir(path.dirname(repoFile), { recursive: true });
    await writeFile(repoFile, 'guidance');
    const tracked = new FsEcosystemMover({
      homeDir: home,
      ambrosioHome: path.join(home, '.ambrosio'),
      workspaceSlug: 'acme',
      codeRoots: [codeRoot],
      runProcess: gitReporting(new Set([repoFile])),
    });
    expect(await tracked.move(repoFile, path.join(archiveDir, 'service', 'AGENTS.md'))).toEqual({
      ok: false,
      errorMessage: 'forbidden',
    });

    const stray = path.join(home, 'notes.md');
    await writeFile(stray, 'notes');
    expect(await tracked.move(stray, path.join(archiveDir, 'notes.md'))).toEqual({
      ok: false,
      errorMessage: 'forbidden',
    });
    expect(await readFile(repoFile, 'utf8')).toBe('guidance');
    expect(await readFile(stray, 'utf8')).toBe('notes');
  });

  it('refuses to move a symbolic link', async () => {
    const { home, archiveDir, mover } = await fixture();
    const target = path.join(home, '.cursor', 'real.md');
    const link = path.join(home, '.cursor', 'link.md');
    await writeFile(target, 'real');
    await symlink(target, link);
    expect(await mover.move(link, path.join(archiveDir, 'link.md'))).toEqual({
      ok: false,
      errorMessage: 'forbidden',
    });
  });

  it('does not overwrite a different existing file on restore and applies the root check to the target', async () => {
    const { home, archiveDir, mover } = await fixture();
    const original = path.join(home, '.cursor', 'rule.md');
    const archived = path.join(archiveDir, '.cursor/rule.md');
    await writeFile(original, 'first');
    await mover.move(original, archived);

    await writeFile(original, 'a different file now');
    expect(await mover.restore(archived, original)).toEqual({
      ok: false,
      errorMessage: 'conflict',
    });
    expect(await readFile(original, 'utf8')).toBe('a different file now');

    const outside = path.join(home, 'outside.md');
    expect(await mover.restore(archived, outside)).toEqual({
      ok: false,
      errorMessage: 'forbidden',
    });
    await expect(stat(outside)).rejects.toThrow();
  });

  it('verifies the SHA-256 digest before unlinking on a cross-device move', async () => {
    const { home, archiveDir, mover } = await fixture();
    const original = path.join(home, '.cursor', 'rule.md');
    const archived = path.join(archiveDir, '.cursor/rule.md');
    await writeFile(original, 'cross device body');
    exdev.active = true;
    expect(await mover.move(original, archived)).toEqual({ ok: true });
    exdev.active = false;
    expect(await readFile(archived, 'utf8')).toBe('cross device body');
    await expect(stat(original)).rejects.toThrow();
    const leftovers = (await readdir(path.dirname(archived))).filter((name) =>
      name.startsWith('.'),
    );
    expect(leftovers).toEqual([]);
  });
});

function scanItem(absolute: string, kind: 'skill' | 'mcp-server'): EcosystemScanItem {
  return {
    entry: {
      path: absolute,
      kind,
      tool: 'cursor',
      scope: 'global',
      owner: 'me',
      bytes: 1,
      alwaysOnTokens: 0,
      onDemandTokens: 0,
      duplicateGroup: null,
      mcpWriteTools: null,
      lastModified: DATE,
      decision: null,
    },
    contentHash: 'h',
    trackedInGit: false,
    lastUsedAt: null,
  } as EcosystemScanItem;
}

describe('FsEcosystemBackup', () => {
  it('writes an encrypted archive of the scanned files and verifies digests at any path', async () => {
    const { home, ambrosioHome } = await fixture();
    const skill = path.join(home, '.cursor', 'skills', 'alpha', 'SKILL.md');
    await writeFile(skill, '# Alpha\n');
    const backup = new FsEcosystemBackup({
      homeDir: home,
      ambrosioHome,
      workspaceSlug: 'acme',
      key: Uint8Array.from({ length: 32 }, (_v, index) => index),
      clock: new FixedClock(),
    });
    const created = await backup.create(CTX, 'scan1', [
      scanItem(skill, 'skill'),
      scanItem(`${path.join(home, '.cursor', 'mcp.json')}#server`, 'mcp-server'),
    ]);
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    const files = await readdir(path.join(ambrosioHome, 'workspaces', 'acme', 'backups'));
    expect(files).toEqual([created.value.archiveId]);
    const bytes = await readFile(
      path.join(ambrosioHome, 'workspaces', 'acme', 'backups', created.value.archiveId),
    );
    expect(bytes.subarray(0, 12).toString('ascii')).toBe('AMBROSIOENC1');

    const digest = sha256Hex(Buffer.from('# Alpha\n'));
    expect((await backup.verifyRestoredDigest(skill, digest)).ok).toBe(true);
    expect((await backup.verifyRestoredDigest(skill, `sha256:${digest}`)).ok).toBe(true);
    expect((await backup.verifyRestoredDigest(skill, 'f'.repeat(64))).ok).toBe(false);
  });
});
