// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ok, sha256Hex, type Clock, type Result } from '@ambrosio/kernel';

import { SecretValue } from '../secrets/keychain.js';
import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { WorkspaceBackupAdapter, type WorkspaceBackupDeps } from './backup.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

const DUMP_BYTES = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0x00, 0xff, 0xfe, 0x01]);

let home = '';

class MemorySecrets {
  readonly values = new Map<string, string>();

  get(name: string): Promise<Result<SecretValue | null>> {
    const value = this.values.get(name);
    return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
  }

  set(name: string, value: string): Promise<Result<void>> {
    this.values.set(name, value);
    return Promise.resolve(ok(undefined));
  }
}

const clock: Clock = { now: () => new Date('2026-01-15T12:00:00.000Z') };

function build(secrets: MemorySecrets): WorkspaceBackupAdapter {
  const deps: WorkspaceBackupDeps = {
    home,
    projectDirectory: '/srv/ambrosio',
    clock,
    secretsFor: () => secrets,
    registry: {
      entryFor: (slug) =>
        slug === 'acme-core'
          ? {
              database: 'ambrosio_ws_acme_core',
              ownerLogin: 'ws_acme_core_owner',
              ownerPasswordSecret: 'db.role.owner',
            }
          : null,
    },
  };
  return new WorkspaceBackupAdapter(deps);
}

function seededSecrets(): MemorySecrets {
  const secrets = new MemorySecrets();
  secrets.values.set('db.role.owner', 'owner-password-value');
  return secrets;
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'backup-test-')));
  runProcessMock.mockImplementation(async (spec) => {
    const args = spec.args;
    if (args.includes('cp')) {
      const source = args[args.length - 2] ?? '';
      const target = args[args.length - 1] ?? '';
      if (source.startsWith('postgres:')) {
        await writeFile(target, DUMP_BYTES);
      }
    }
    return ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 });
  });
});

afterEach(async () => {
  runProcessMock.mockReset();
  await rm(home, { recursive: true, force: true });
});

function callsWith(tool: string): ProcessSpec[] {
  return runProcessMock.mock.calls
    .map((call) => call[0])
    .filter((spec) => spec.args.includes(tool));
}

describe('WorkspaceBackupAdapter', () => {
  it('dumps without a password in argv and writes an owner-only archive in the workspace backups directory', async () => {
    const result = await build(seededSecrets()).backup({ workspaceSlug: 'acme-core' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const dump = callsWith('pg_dump')[0];
    expect(dump?.args).toContain('-Fc');
    expect(dump?.args).toContain('ambrosio_ws_acme_core');
    expect(dump?.args).toContain('ws_acme_core_owner');
    expect(dump?.args.join(' ')).not.toContain('owner-password-value');
    expect(dump?.env?.['PGPASSWORD']).toBe('owner-password-value');
    expect(dump?.env?.['PATH']).toBeTruthy();

    expect(
      result.value.path.startsWith(
        path.join(home, 'workspaces', 'acme-core', 'backups') + path.sep,
      ),
    ).toBe(true);
    const info = await stat(result.value.path);
    expect(info.mode & 0o777).toBe(0o600);
    expect(result.value.sizeBytes).toBe(info.size);
    expect(result.value.sha256).toBe(sha256Hex(await readFile(result.value.path)));
    expect(result.value.createdAt).toBe('2026-01-15T12:00:00.000Z');
    expect(result.value.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('refuses an invalid workspace slug before running anything', async () => {
    const result = await build(seededSecrets()).backup({ workspaceSlug: '../etc' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('refuses a restore path inside another workspace root', async () => {
    const adapter = build(seededSecrets());
    const other = path.join(
      home,
      'workspaces',
      'other-ws',
      'backups',
      'backup-2026-01-15T12-00-00-000Z',
    );
    const result = await adapter.restore({ workspaceSlug: 'acme-core', path: other });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(callsWith('pg_restore')).toHaveLength(0);
  });

  it('restores a verified archive through pg_restore', async () => {
    const secrets = seededSecrets();
    const adapter = build(secrets);
    const created = await adapter.backup({ workspaceSlug: 'acme-core' });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const restored = await adapter.restore({
      workspaceSlug: 'acme-core',
      path: created.value.path,
    });
    expect(restored.ok).toBe(true);
    const restore = callsWith('pg_restore')[0];
    expect(restore?.args.join(' ')).not.toContain('owner-password-value');
    expect(restore?.args).toContain('ambrosio_ws_acme_core');
  });

  it('returns validation_failed for a tampered archive and never calls pg_restore', async () => {
    const adapter = build(seededSecrets());
    const created = await adapter.backup({ workspaceSlug: 'acme-core' });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const bytes = await readFile(created.value.path);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    await writeFile(created.value.path, bytes);
    const restored = await adapter.restore({
      workspaceSlug: 'acme-core',
      path: created.value.path,
    });
    expect(!restored.ok && restored.error.code).toBe('validation_failed');
    expect(callsWith('pg_restore')).toHaveLength(0);
  });

  it('returns validation_failed when the workspace key differs from the one that sealed the archive', async () => {
    const adapter = build(seededSecrets());
    const created = await adapter.backup({ workspaceSlug: 'acme-core' });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const wrongKey = seededSecrets();
    wrongKey.values.set('backup.key', 'ab'.repeat(32));
    const restored = await build(wrongKey).restore({
      workspaceSlug: 'acme-core',
      path: created.value.path,
    });
    expect(!restored.ok && restored.error.code).toBe('validation_failed');
    expect(callsWith('pg_restore')).toHaveLength(0);
  });

  it('lists backups newest first', async () => {
    const secrets = seededSecrets();
    let current = '2026-01-15T12:00:00.000Z';
    const adapter = new WorkspaceBackupAdapter({
      home,
      projectDirectory: '/srv/ambrosio',
      clock: { now: () => new Date(current) },
      secretsFor: () => secrets,
      registry: {
        entryFor: () => ({
          database: 'ambrosio_ws_acme_core',
          ownerLogin: 'ws_acme_core_owner',
          ownerPasswordSecret: 'db.role.owner',
        }),
      },
    });
    await adapter.backup({ workspaceSlug: 'acme-core' });
    current = '2026-01-16T12:00:00.000Z';
    await adapter.backup({ workspaceSlug: 'acme-core' });
    const listed = await adapter.list({ workspaceSlug: 'acme-core' });
    expect(listed.ok && listed.value.map((item) => item.createdAt)).toEqual([
      '2026-01-16T12:00:00.000Z',
      '2026-01-15T12:00:00.000Z',
    ]);
  });

  it('refuses a workspace that is not registered', async () => {
    const result = await build(seededSecrets()).backup({ workspaceSlug: 'unknown-ws' });
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});
