// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import type { Logger } from '@ambrosio/app-kit';
import { appError, err, ok, toIso, type Clock, type Result } from '@ambrosio/kernel';
import { HOME_CONFIG_DEFAULTS, HOME_DIR_MODE, HOME_DIRS, HOME_FILE_MODE } from '@ambrosio/schemas';

import type { LoadedConfig } from './config.js';
import {
  EXPECTED_SCHEMA_VERSION,
  runStartup,
  SESSION_TOKEN_BYTES,
  type AtomicWrite,
  type StartupDeps,
} from './startup.js';

async function loadAdapterHomeFs(): Promise<{
  ensureHomeLayout: (home: string) => Promise<Result<unknown>>;
  writeFileAtomic: AtomicWrite;
}> {
  // The adapters fs barrel is empty; load the home and atomic modules from the package tree.
  const require = createRequire(import.meta.url);
  const adaptersEntry = require.resolve('@ambrosio/adapters');
  const adaptersRoot = path.dirname(path.dirname(adaptersEntry));
  const homeModule = (await import(path.join(adaptersRoot, 'src/fs/home.js'))) as {
    ensureHomeLayout: (home: string) => Promise<Result<unknown>>;
  };
  const atomicModule = (await import(path.join(adaptersRoot, 'src/fs/atomic.js'))) as {
    writeFileAtomic: AtomicWrite;
  };
  return {
    ensureHomeLayout: homeModule.ensureHomeLayout,
    writeFileAtomic: atomicModule.writeFileAtomic,
  };
}

async function adapterEnsureHomeLayout(home: string): Promise<Result<void>> {
  const { ensureHomeLayout } = await loadAdapterHomeFs();
  const layout = await ensureHomeLayout(home);
  if (!layout.ok) {
    return layout;
  }
  return ok(undefined);
}

function decodeSessionTokenFile(content: string): Buffer {
  const line = content.endsWith('\n') ? content.slice(0, -1) : content;
  return Buffer.from(line, 'base64url');
}

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const logger: Logger & { lines: string[] } = {
    lines,
    debug: (message) => {
      lines.push(message);
    },
    info: (message) => {
      lines.push(message);
    },
    warn: (message) => {
      lines.push(message);
    },
    error: (message) => {
      lines.push(message);
    },
    child: () => logger,
  };
  return logger;
}

function baseConfig(home: string): LoadedConfig {
  return {
    home,
    config: HOME_CONFIG_DEFAULTS,
    sources: {},
  };
}

function baseDeps(overrides: Partial<StartupDeps>): StartupDeps {
  const logger = fakeLogger();
  const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };
  return {
    config: baseConfig('/tmp/home'),
    ensureHomeLayout: () => Promise.resolve(ok(undefined)),
    writeFileAtomic: () => Promise.resolve(ok(undefined)),
    listWorkspaces: () =>
      Promise.resolve(ok({ defaultSlug: 'ws-oss', slugs: ['ws-oss', 'ws-client'] })),
    acceptSessionToken: () => undefined,
    checkDatabase: () => Promise.resolve(ok(undefined)),
    checkSchemaVersion: () => Promise.resolve(ok({ version: EXPECTED_SCHEMA_VERSION })),
    randomBytes: () => new Uint8Array(SESSION_TOKEN_BYTES).fill(9),
    clock,
    logger,
    ...overrides,
  };
}

describe('runStartup', () => {
  it('refuses to start on schema version mismatch with schema_mismatch and expected/actual', async () => {
    const result = await runStartup(
      baseDeps({
        checkSchemaVersion: () =>
          Promise.resolve(
            err(
              appError('schema_mismatch', 'schema version mismatch', {
                expected: EXPECTED_SCHEMA_VERSION,
                actual: '001',
              }),
            ),
          ),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
      expect(result.error.details?.['expected']).toBe(EXPECTED_SCHEMA_VERSION);
      expect(result.error.details?.['actual']).toBe('001');
      expect(result.error.message).toContain('ambrosio up');
    }
  });

  it('creates home dirs 0700 and session-token 0600 through the real home and atomic writers', async () => {
    const { writeFileAtomic: writeFileAtomicAdapter } = await loadAdapterHomeFs();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ambrosio-startup-'));
    const looseDir = HOME_DIRS[0];
    if (looseDir === undefined) {
      throw new Error('HOME_DIRS must not be empty');
    }
    const loosePath = path.join(home, looseDir);
    await fs.mkdir(loosePath, { recursive: true, mode: 0o755 });
    await fs.chmod(loosePath, 0o755);
    for (const slug of ['ws-oss', 'ws-client']) {
      await fs.mkdir(path.join(home, 'workspaces', slug), { recursive: true, mode: 0o700 });
    }

    const result = await runStartup(
      baseDeps({
        config: baseConfig(home),
        ensureHomeLayout: adapterEnsureHomeLayout,
        writeFileAtomic: writeFileAtomicAdapter,
      }),
    );
    expect(result.ok).toBe(true);

    expect((await fs.stat(loosePath)).mode & 0o777).toBe(HOME_DIR_MODE);
    for (const dir of HOME_DIRS) {
      const dirStat = await fs.stat(path.join(home, dir));
      expect(dirStat.mode & 0o777).toBe(HOME_DIR_MODE);
    }

    await expect(fs.stat(path.join(home, 'session-token'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    for (const slug of ['ws-oss', 'ws-client']) {
      const workspaceTokenPath = path.join(home, 'workspaces', slug, 'session-token');
      expect((await fs.stat(workspaceTokenPath)).mode & 0o777).toBe(HOME_FILE_MODE);
      const body = await fs.readFile(workspaceTokenPath, 'utf8');
      expect(decodeSessionTokenFile(body)).toHaveLength(SESSION_TOKEN_BYTES);
    }
  });

  it('writes the session token through the injected atomic writer with the expected path, mode and payload', async () => {
    const home = '/tmp/ambrosio-startup-fake-home';
    const tokenMaterial = new Uint8Array(SESSION_TOKEN_BYTES).fill(3);
    const writes: Array<{
      target: string;
      data: string | Uint8Array;
      mode: number | undefined;
    }> = [];
    const recordingWriter: AtomicWrite = (target, data, options) => {
      writes.push({ target, data, mode: options?.mode });
      return Promise.resolve(ok(undefined));
    };

    const result = await runStartup(
      baseDeps({
        config: baseConfig(home),
        randomBytes: () => tokenMaterial,
        writeFileAtomic: recordingWriter,
      }),
    );

    expect(result.ok).toBe(true);
    expect(writes.map((entry) => entry.target)).toEqual([
      path.join(home, 'workspaces', 'ws-oss', 'session-token'),
      path.join(home, 'workspaces', 'ws-client', 'session-token'),
    ]);
    const write = writes[0];
    expect(write?.mode).toBe(HOME_FILE_MODE);
    const payload =
      typeof write?.data === 'string'
        ? write.data
        : Buffer.from(write?.data ?? []).toString('utf8');
    expect(decodeSessionTokenFile(payload)).toEqual(Buffer.from(tokenMaterial));
  });

  it('writes a fresh session token on every startup run', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ambrosio-startup-retoken-'));
    const tokens: string[] = [];
    const recordingWriter: AtomicWrite = (target, data) => {
      tokens.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      return Promise.resolve(ok(undefined));
    };

    let randomCall = 0;
    const sequencedRandom = (size: number): Uint8Array => {
      randomCall += 1;
      return new Uint8Array(size).fill(randomCall);
    };
    const first = await runStartup(
      baseDeps({
        config: baseConfig(home),
        writeFileAtomic: recordingWriter,
        randomBytes: sequencedRandom,
      }),
    );
    const second = await runStartup(
      baseDeps({
        config: baseConfig(home),
        writeFileAtomic: recordingWriter,
        randomBytes: sequencedRandom,
      }),
    );

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(tokens).toHaveLength(4);
    expect(tokens[0]).not.toBe(tokens[2]);
    expect(tokens[1]).not.toBe(tokens[3]);
  });

  it('session token never appears in the report or logger output', async () => {
    const token = new Uint8Array(SESSION_TOKEN_BYTES).fill(7);
    const encoded = Buffer.from(token).toString('base64url');
    const logger = fakeLogger();
    const result = await runStartup(
      baseDeps({
        randomBytes: () => token,
        logger,
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const serialized = JSON.stringify(result.value);
      expect(serialized).not.toContain(encoded);
      expect(serialized).toContain('created');
    }
    expect(logger.lines.join('\n')).not.toContain(encoded);
  });

  it('fails with unavailable when the database is unreachable and skips the schema version check', async () => {
    let schemaCalled = false;
    const result = await runStartup(
      baseDeps({
        checkDatabase: () => Promise.resolve(err(appError('unavailable', 'database unreachable'))),
        checkSchemaVersion: () => {
          schemaCalled = true;
          return Promise.resolve(ok({ version: EXPECTED_SCHEMA_VERSION }));
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(schemaCalled).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      const checks = result.error.details?.['checks'] as Array<{ name: string; detail?: string }>;
      expect(checks?.find((check) => check.name === 'schema_version')?.detail).toBe('not run');
    }
  });

  it('maps home layout failures to precondition_failed', async () => {
    const result = await runStartup(
      baseDeps({
        ensureHomeLayout: () =>
          Promise.resolve(err(appError('unavailable', 'Could not create home directory'))),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('checks run in fixed order and later checks are marked not run after a failure', async () => {
    const calls: string[] = [];
    const result = await runStartup(
      baseDeps({
        ensureHomeLayout: () => {
          calls.push('home');
          return Promise.resolve(err(appError('precondition_failed', 'home blocked')));
        },
        writeFileAtomic: () => {
          calls.push('session_token');
          return Promise.resolve(ok(undefined));
        },
        checkDatabase: () => {
          calls.push('database');
          return Promise.resolve(ok(undefined));
        },
        checkSchemaVersion: () => {
          calls.push('schema_version');
          return Promise.resolve(ok({ version: EXPECTED_SCHEMA_VERSION }));
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(calls).toEqual(['home']);
    if (!result.ok) {
      const checks = result.error.details?.['checks'] as Array<{ name: string; detail?: string }>;
      expect(checks?.map((check) => check.name)).toEqual([
        'config',
        'home',
        'workspace_registry',
        'session_token',
        'database',
        'schema_version',
      ]);
      expect(checks?.slice(2).every((check) => check.detail === 'not run')).toBe(true);
    }
  });

  it('names the workspace whose database schema version differs and stops startup', async () => {
    const result = await runStartup(
      baseDeps({
        checkSchemaVersion: (slug) =>
          Promise.resolve(
            slug === 'ws-client'
              ? err(
                  appError('schema_mismatch', 'schema version mismatch', {
                    expected: EXPECTED_SCHEMA_VERSION,
                    actual: '001',
                  }),
                )
              : ok({ version: EXPECTED_SCHEMA_VERSION }),
          ),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
      expect(result.error.details?.['slug']).toBe('ws-client');
      expect(result.error.message).toContain('ws-client');
      const checks = result.error.details?.['checks'] as Array<{ name: string; detail?: string }>;
      expect(checks.find((check) => check.name === 'schema_version')?.detail).toContain(
        'ws-client',
      );
    }
  });

  it('fails closed when the workspace registry cannot be read or has no default', async () => {
    const unreadable = await runStartup(
      baseDeps({
        listWorkspaces: () => Promise.resolve(err(appError('unavailable', 'registry unreadable'))),
      }),
    );
    expect(unreadable.ok).toBe(false);
    const noDefault = await runStartup(
      baseDeps({
        listWorkspaces: () => Promise.resolve(ok({ defaultSlug: null, slugs: [] })),
      }),
    );
    expect(noDefault.ok).toBe(false);
    if (!noDefault.ok) {
      expect(noDefault.error.code).toBe('precondition_failed');
    }
  });

  it('hands every workspace its own fresh bearer token', async () => {
    let call = 0;
    const accepted = new Map<string, string>();
    const result = await runStartup(
      baseDeps({
        randomBytes: (size) => new Uint8Array(size).fill((call += 1)),
        acceptSessionToken: (slug, token) => accepted.set(slug, token),
      }),
    );
    expect(result.ok).toBe(true);
    expect([...accepted.keys()]).toEqual(['ws-oss', 'ws-client']);
    expect(accepted.get('ws-oss')).not.toBe(accepted.get('ws-client'));
  });

  it('records startedAt from the injected clock on success', async () => {
    const clock: Clock = { now: () => new Date('2026-03-04T05:06:07.000Z') };
    const result = await runStartup(baseDeps({ clock }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.startedAt).toBe(toIso(clock.now()));
      expect(result.value.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
    }
  });
});
