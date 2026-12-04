// SPDX-License-Identifier: Apache-2.0
/* eslint-disable @typescript-eslint/require-await -- fakes implement async ports without awaiting */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { err, ok, type Result, appError, type AppError } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import { SecretValue, type SecretStore } from '../secrets/keychain.js';
import type { ProcessResult, ProcessSpec } from '../system/process.js';

import {
  AgeExternalSidecarStore,
  createInstallScriptRunner,
  sidecarSecretName,
  type ActivateReceipt,
  type SidecarLogFields,
} from './age-sidecar-store.js';

const slug = 'acme-core' as WorkspaceSlug;
const packageKey = 'acme/notes';

let home = '';
const secretValues = new Map<string, string>();
const logs: SidecarLogFields[] = [];
const processSpecs: ProcessSpec[] = [];

function fakeSecrets(): SecretStore {
  return {
    async get(name) {
      const value = secretValues.get(name);
      return ok(value === undefined ? null : new SecretValue(value));
    },
    async has(name) {
      return ok(secretValues.has(name));
    },
    async set(name, value) {
      secretValues.set(name, value);
      return ok(undefined);
    },
    async delete(name) {
      secretValues.delete(name);
      return ok(undefined);
    },
  };
}

function store(
  run?: (spec: ProcessSpec) => Promise<Result<ProcessResult, AppError>>,
): AgeExternalSidecarStore {
  return new AgeExternalSidecarStore({
    home,
    secretsFor: () => fakeSecrets(),
    sandboxImage: 'ambrosio-sandbox:local',
    log: (fields) => logs.push(fields),
    ...(run === undefined ? {} : { run }),
  });
}

const receipt: ActivateReceipt = {
  action: 'package.activate',
  packageKey,
  consumedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'amb-sidecar-'));
  secretValues.clear();
  logs.length = 0;
  processSpecs.length = 0;
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function sidecarDir(): string {
  return path.join(home, 'workspaces', slug, 'sidecars', 'acme--notes');
}

describe('AgeExternalSidecarStore', () => {
  it('provisions an owner-only directory and keeps the identity in the keychain', async () => {
    expect((await store().provision(slug, packageKey)).ok).toBe(true);
    expect((await stat(sidecarDir())).mode & 0o777).toBe(0o700);
    const stored = secretValues.get(sidecarSecretName(packageKey));
    expect(stored).toMatch(/^AGE-SECRET-KEY-1/);
    const again = await store().provision(slug, packageKey);
    expect(again.ok).toBe(true);
    expect(secretValues.get(sidecarSecretName(packageKey))).toBe(stored);
  });

  it('derives keychain names that satisfy the dotted lower-case pattern', () => {
    for (const key of ['notes', 'acme/notes', 'acme-core/long-name']) {
      expect(sidecarSecretName(key)).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/);
    }
    expect(sidecarSecretName('acme/notes')).not.toBe(sidecarSecretName('acmenotes'));
  });

  it('writes ciphertext that differs from the plaintext and decrypts it back', async () => {
    const sidecar = store();
    await sidecar.provision(slug, packageKey);
    const plaintext = new TextEncoder().encode('personal ledger entry 42');
    expect((await sidecar.write(slug, packageKey, 'notes/ledger.txt', plaintext)).ok).toBe(true);
    const file = path.join(sidecarDir(), 'notes', 'ledger.txt');
    const onDisk = await readFile(file);
    expect(onDisk.includes(Buffer.from('personal ledger entry 42'))).toBe(false);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const read = await sidecar.read(slug, packageKey, 'notes/ledger.txt', {
      runPackageKey: packageKey,
    });
    expect(read.ok && new TextDecoder().decode(read.value)).toBe('personal ledger entry 42');
  });

  it('refuses to decrypt for any package other than the owner', async () => {
    const sidecar = store();
    await sidecar.provision(slug, packageKey);
    await sidecar.write(slug, packageKey, 'a.txt', new Uint8Array([1, 2, 3]));
    const read = await sidecar.read(slug, packageKey, 'a.txt', { runPackageKey: 'acme/other' });
    expect(!read.ok && read.error.code).toBe('forbidden');
  });

  it('refuses a path that escapes the sidecar directory', async () => {
    const sidecar = store();
    await sidecar.provision(slug, packageKey);
    const written = await sidecar.write(slug, packageKey, '../escape.bin', new Uint8Array([1]));
    expect(written.ok).toBe(false);
    expect((await readdir(path.join(home, 'workspaces', slug, 'sidecars'))).sort()).toEqual([
      'acme--notes',
    ]);
  });

  it('refuses a sidecar directory that already exists as a symlink', async () => {
    const root = path.join(home, 'workspaces', slug);
    await mkdir(path.join(root, 'sidecars'), { recursive: true, mode: 0o700 });
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'amb-sidecar-target-'));
    try {
      await symlink(elsewhere, path.join(root, 'sidecars', 'acme--notes'));
      const provisioned = await store().provision(slug, packageKey);
      expect(!provisioned.ok && provisioned.error.code).toBe('forbidden');
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('requires provisioning before writing', async () => {
    const written = await store().write(slug, packageKey, 'a.txt', new Uint8Array([1]));
    expect(!written.ok && written.error.code).toBe('precondition_failed');
  });

  it('logs only the package, a path hash and the byte count', async () => {
    const sidecar = store();
    await sidecar.provision(slug, packageKey);
    await sidecar.write(
      slug,
      packageKey,
      'secret-name.txt',
      new TextEncoder().encode('top secret body'),
    );
    expect(logs).toEqual([
      {
        pkg: packageKey,
        relPathHash: createHash('sha256').update('secret-name.txt').digest('hex').slice(0, 16),
        bytes: 15,
      },
    ]);
    const serialised = JSON.stringify(logs);
    expect(serialised).not.toContain('top secret body');
    expect(serialised).not.toContain('secret-name');
  });
});

describe('runInstallScript', () => {
  async function packageDir(): Promise<string> {
    const dir = await mkdtemp(path.join(home, 'pkg-'));
    await mkdir(path.join(dir, 'scripts'));
    await writeFile(path.join(dir, 'scripts', 'install.sh'), 'echo ready > "$SIDECAR_DIR/state"\n');
    return dir;
  }

  it('needs a consumed package.activate receipt', async () => {
    const sidecar = store(async (spec) => {
      processSpecs.push(spec);
      return ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 });
    });
    await sidecar.provision(slug, packageKey);
    const dir = await packageDir();
    const missing = await sidecar.runInstallScript({
      workspaceSlug: slug,
      packageKey,
      packageDir: dir,
      entry: 'scripts/install.sh',
      receipt: undefined,
    });
    expect(!missing.ok && missing.error.code).toBe('approval_required');
    const wrongPackage = await sidecar.runInstallScript({
      workspaceSlug: slug,
      packageKey,
      packageDir: dir,
      entry: 'scripts/install.sh',
      receipt: { ...receipt, packageKey: 'acme/other' },
    });
    expect(!wrongPackage.ok && wrongPackage.error.code).toBe('approval_required');
    expect(processSpecs).toEqual([]);
  });

  it('runs with no network and only the sidecar directory writable', async () => {
    const sidecar = store(async (spec) => {
      processSpecs.push(spec);
      return ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 });
    });
    await sidecar.provision(slug, packageKey);
    const dir = await packageDir();
    const ran = await sidecar.runInstallScript({
      workspaceSlug: slug,
      packageKey,
      packageDir: dir,
      entry: 'scripts/install.sh',
      receipt,
    });
    expect(ran.ok && ran.value.exitCode).toBe(0);
    const args = processSpecs[0]?.args ?? [];
    expect(processSpecs[0]?.command).toBe('docker');
    expect(args).toContain('--network=none');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--read-only');
    expect(args).toContain(`type=bind,source=${dir},target=/package,readonly`);
    expect(args).toContain(`type=bind,source=${sidecarDir()},target=/sidecar`);
    expect(
      args.filter((arg) => arg.startsWith('type=bind') && !arg.endsWith(',readonly')),
    ).toHaveLength(1);
  });

  it('rejects entries outside scripts/', async () => {
    const sidecar = store();
    await sidecar.provision(slug, packageKey);
    const ran = await sidecar.runInstallScript({
      workspaceSlug: slug,
      packageKey,
      packageDir: await packageDir(),
      entry: '../evil.sh',
      receipt,
    });
    expect(!ran.ok && ran.error.code).toBe('validation_failed');
  });

  it('adapts to the runner port and refuses a script whose hash changed', async () => {
    const sidecar = store(async () => ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }));
    await sidecar.provision(slug, packageKey);
    const dir = await packageDir();
    const digest = createHash('sha256')
      .update(await readFile(path.join(dir, 'scripts', 'install.sh')))
      .digest('hex');
    const runner = createInstallScriptRunner(sidecar, async () =>
      ok({ workspaceSlug: slug, packageDir: dir, entry: 'scripts/install.sh', receipt }),
    );
    const good = await runner.run({ packageKey, scriptSha256: `sha256:${digest}` });
    expect(good.ok && good.value.exitCode).toBe(0);
    const bad = await runner.run({ packageKey, scriptSha256: 'sha256:' + '0'.repeat(64) });
    expect(!bad.ok && bad.error.code).toBe('payload_hash_mismatch');
  });

  it('passes a runner failure through unchanged', async () => {
    const sidecar = store(async () => err(appError('unavailable', 'docker is not running')));
    await sidecar.provision(slug, packageKey);
    const ran = await sidecar.runInstallScript({
      workspaceSlug: slug,
      packageKey,
      packageDir: await packageDir(),
      entry: 'scripts/install.sh',
      receipt,
    });
    expect(!ran.ok && ran.error.code).toBe('unavailable');
  });
});
