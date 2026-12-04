// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { BackupResponse } from '@ambrosio/schemas';
import { HOME_CONFIG_DEFAULTS, type HomeConfig } from '@ambrosio/schemas';

import type { CliContext, ExecOutput, ExecRequest } from '../context.js';
import type { ExecFn } from '../context.js';
import { createCliContext } from '../context.js';
import { markExecStdinCapable } from '../exec.js';
import type { HomeConfigData } from '../config.js';
import { runCli } from '../program.js';
import { createMemorySecretStore, type MemorySecretStore } from '../testing/cli-harness.js';

import { DEFAULT_CORE_REPO_DIR } from './infra-repo-root.js';
import {
  DEFAULT_COMPOSE_FILE,
  browserOpenerForPlatform,
  infraCommands,
  probePublicHealth,
  BROWSER_OPEN_REDIRECT_FILE,
  resolveComposeContext,
  resolveServerLauncherPath,
  safetyBackup,
  UP_TIMEOUT_MS,
  type ComposeContext,
} from './infra.js';
import { resolveRestorePath } from './infra-restore-path.js';
import { stopServerProcess } from './infra-server-process.js';
type RecordedExec = ExecRequest & { readonly output: ExecOutput };

type FakeContextOverrides = Partial<CliContext> & {
  readonly homeDir?: string;
  readonly testEnv?: NodeJS.ProcessEnv;
  readonly stdinCapable?: boolean;
};

function problemCode(stderr: string[]): string {
  const body = JSON.parse(stderr.join('')) as { code: string };
  return body.code;
}

function testHomeConfig(codeRoot: string): Result<HomeConfigData, AppError> {
  return ok({
    ...structuredClone(HOME_CONFIG_DEFAULTS),
    codeRoot,
  } satisfies HomeConfig);
}

async function seedTestAmbrosioCheckout(home: string): Promise<void> {
  const repo = path.join(home, DEFAULT_CORE_REPO_DIR);
  await mkdir(repo, { recursive: true });
  await writeFile(path.join(repo, DEFAULT_COMPOSE_FILE), 'services:\n', { mode: 0o644 });
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'ambrosio' }), 'utf8');
  const serverDist = path.join(repo, 'apps', 'server', 'dist');
  await mkdir(serverDist, { recursive: true });
  await writeFile(path.join(serverDist, 'main.js'), 'export {};\n');
  const serverSrc = path.join(repo, 'apps', 'server', 'src');
  await mkdir(serverSrc, { recursive: true });
  await writeFile(path.join(serverSrc, 'main.ts'), 'export {};\n');
}

function fetchUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function fakeContext(
  execImpl: (req: ExecRequest) => ExecOutput | Promise<ExecOutput>,
  fetchImpl?: typeof fetch,
  overrides?: FakeContextOverrides,
  stdoutChunks?: string[],
  stderrChunks?: string[],
): CliContext {
  const recorded: RecordedExec[] = [];
  const memorySecrets = new Map<string, MemorySecretStore>();
  const fetchFn: typeof fetch = fetchImpl ?? (vi.fn() as typeof fetch);
  const captured = stdoutChunks ?? [];
  const capturedErr = stderrChunks ?? [];
  const baseHome = typeof overrides?.homeDir === 'string' ? overrides.homeDir : '/tmp/fake-home';
  let fakeHomeDir = baseHome;
  const execBody: ExecFn = (req) =>
    Promise.resolve(execImpl(req)).then(async (output) => {
      if (req.command === process.execPath) {
        await writeFile(path.join(fakeHomeDir, 'server.pid'), '4242\n');
      }
      recorded.push({ ...req, output });
      return ok(output);
    });
  const baseEnv: NodeJS.ProcessEnv = {
    HOME: baseHome,
    AMBROSIO_HOME: baseHome,
    ...(overrides?.testEnv ?? {}),
  };
  if (typeof overrides?.homeDir === 'string') {
    if (baseEnv.AMBROSIO_COMPOSE_FILE === undefined) {
      baseEnv.AMBROSIO_COMPOSE_FILE = path.join(
        overrides.homeDir,
        DEFAULT_CORE_REPO_DIR,
        DEFAULT_COMPOSE_FILE,
      );
    }
  }
  const ctx = createCliContext({
    env: baseEnv,
    osHomeDir: baseHome,
    stdout: {
      write: (chunk: string) => {
        captured.push(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        capturedErr.push(chunk);
        return true;
      },
    },
    isTty: false,
    fetch: fetchFn,
    exec: overrides?.stdinCapable === false ? execBody : markExecStdinCapable(execBody),
    now: { now: () => new Date('2026-01-15T12:00:00.000Z') },
    sleep: () => Promise.resolve(),
    secretStoreFor: (slug) => {
      let store = memorySecrets.get(slug);
      if (store === undefined) {
        store = createMemorySecretStore();
        memorySecrets.set(slug, store);
      }
      return store;
    },
  });
  const withRecorded = ctx as CliContext & { recorded: RecordedExec[] };
  withRecorded.recorded = recorded;
  if (overrides !== undefined) {
    const { homeDir: overrideHome, testEnv: overrideEnv, ...restOverrides } = overrides;
    void overrideHome;
    void overrideEnv;
    Object.assign(withRecorded, restOverrides);
    if (typeof overrides.homeDir === 'string') {
      fakeHomeDir = overrides.homeDir;
    }
  }
  return withRecorded;
}

const composeFixture: ComposeContext = {
  composeFile: '/repo/docker-compose.yml',
  composeDir: '/repo',
  repoRoot: '/repo',
};

describe('compose context', () => {
  it('uses AMBROSIO_COMPOSE_FILE under the fake home instead of the workspace checkout', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-compose-home-'));
    const composePath = path.join(home, DEFAULT_CORE_REPO_DIR, DEFAULT_COMPOSE_FILE);
    await seedTestAmbrosioCheckout(home);
    const ctx = fakeContext(() => ({ exitCode: 0, stdout: '', stderr: '' }), undefined, {
      homeDir: home,
      config: () => Promise.resolve(testHomeConfig(home)),
    });
    const resolved = await resolveComposeContext(ctx);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.composeFile).toBe(composePath);
    }
    await rm(home, { recursive: true, force: true });
  });
});

function composeSubcommand(req: ExecRequest): readonly string[] {
  const composeAt = req.args.indexOf('compose');
  if (composeAt < 0) {
    return req.args;
  }
  const fileFlagAt = req.args.indexOf('-f', composeAt);
  if (fileFlagAt < 0) {
    return req.args.slice(composeAt + 1);
  }
  return req.args.slice(fileFlagAt + 2);
}

type DockerState = {
  /** Exit code of `flyway migrate`; with `failMigrateFor` set it applies to that database only. */
  flywayExit: number;
  failMigrateFor?: string;
  /** Databases whose `flyway info` reports a pending migration. */
  pending?: readonly string[];
  backupExit?: number;
  /** Receives every SQL script psql reads on its standard input. */
  sql?: string[];
};

function flywayDatabase(sub: readonly string[]): string {
  const url = sub.find((arg) => arg.startsWith('FLYWAY_URL='));
  return url === undefined ? '' : (url.split('/').at(-1) ?? '');
}

function dockerHandler(state: DockerState): (req: ExecRequest) => ExecOutput | Promise<ExecOutput> {
  let dumps = 0;
  return (req) => {
    if (req.command === 'docker' && req.args[0] === 'version') {
      return { exitCode: 0, stdout: 'Docker', stderr: '' };
    }
    const sub = composeSubcommand(req);
    const head = sub[0];
    if (head === 'up' && sub[1] === '-d') {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (sub.includes('pg_isready')) {
      return { exitCode: 0, stdout: 'accepting', stderr: '' };
    }
    if (head === 'exec' && sub.includes('psql')) {
      if (req.stdinFileDescriptor !== undefined) {
        state.sql?.push(readFileSync(req.stdinFileDescriptor, 'utf8'));
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (head === 'run' && sub.includes('flyway')) {
      const database = flywayDatabase(sub);
      if (sub.includes('info')) {
        const migrations = [{ version: '1', state: 'Success' }];
        if (state.pending?.includes(database) === true) {
          migrations.push({ version: '2', state: 'Pending' });
        }
        return {
          exitCode: 0,
          stdout: `Flyway banner line\n${JSON.stringify({ schemaName: database, migrations })}\n`,
          stderr: '',
        };
      }
      const failing = state.failMigrateFor === undefined || state.failMigrateFor === database;
      if (state.flywayExit !== 0 && failing) {
        return { exitCode: state.flywayExit, stdout: 'flyway error line', stderr: '' };
      }
      return { exitCode: 0, stdout: 'migrated', stderr: '' };
    }
    if (head === 'run' && sub.includes('backup')) {
      const exitCode = state.backupExit ?? 0;
      const database = (sub.find((arg) => arg.startsWith('PGDATABASE=')) ?? '').slice(11);
      const directory = req.env?.['AMBROSIO_BACKUP_DIR'];
      if (exitCode !== 0 || directory === undefined) {
        return { exitCode, stdout: '', stderr: 'backup failed' };
      }
      dumps += 1;
      const stamp = `20260115T1200${String(dumps).padStart(2, '0')}Z`;
      return mkdir(directory, { recursive: true })
        .then(() => writeFile(path.join(directory, `ambrosio-${database}-${stamp}.dump`), 'dump'))
        .then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
    }
    if (req.command === process.execPath) {
      const homeDir = req.args.at(-3);
      if (typeof homeDir === 'string') {
        return writeFile(path.join(homeDir, 'server.pid'), '4242\n').then(() => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
        }));
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

type RegistrySeedEntry = { slug: string; state: 'active' | 'hibernated' | 'archived' };

async function seedRegistry(
  home: string,
  defaultSlug: string,
  entries: readonly RegistrySeedEntry[],
): Promise<void> {
  const dir = path.join(home, 'supervisor');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const workspaces = entries.map((entry) => ({
    slug: entry.slug,
    displayName: entry.slug,
    root: path.join(home, 'workspaces', entry.slug, 'root'),
    databaseName: `ambrosio_ws_${entry.slug.replace(/-/g, '_')}`,
    keychainPrefix: `ambrosio.${entry.slug}`,
    repoRealpaths: [],
    state: entry.state,
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
  await writeFile(
    path.join(dir, 'workspaces.json'),
    JSON.stringify({ version: 1, defaultSlug, workspaces }),
    { mode: 0o600 },
  );
}

/** Refuses the first health probe, then reports a healthy server, as a freshly started one does. */
function serverComesUpFetch(): typeof fetch {
  let probes = 0;
  return vi.fn((input: string | URL | Request) => {
    const href = fetchUrl(input);
    if (!href.endsWith('/api/v2/ws/default/health')) {
      return Promise.reject(new Error('unexpected'));
    }
    probes += 1;
    if (probes === 1) {
      return Promise.reject(
        Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
      );
    }
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ status: 'ok', schemaVersion: '008', checks: [] }),
    } as Response);
  });
}

describe('up command ordering', () => {
  it('exits 0 with already running when health is ok and does not start compose or the server', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-already-'));
    await seedTestAmbrosioCheckout(home);
    const healthJson = { status: 'ok', schemaVersion: '008', checks: [] };
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const href = fetchUrl(input);
      if (/\/api\/v2\/ws\/[^/]+\/health$/.test(href)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(healthJson),
        } as Response);
      }
      return Promise.reject(new Error('unexpected'));
    }) as unknown as typeof fetch;
    let composeUp = false;
    let launcherCalled = false;
    const stdout: string[] = [];
    const ctx = fakeContext(
      (req) => {
        const joined = req.args.join(' ');
        if (joined.includes('up -d') && !joined.includes('postgres')) {
          composeUp = true;
        }
        if (req.command === process.execPath) {
          launcherCalled = true;
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['up'], [infraCommands], ctx);
    expect(exit).toBe(0);
    expect(composeUp).toBe(false);
    expect(launcherCalled).toBe(false);
    expect(stdout.join('')).toContain('already running');
    await rm(home, { recursive: true, force: true });
  });

  it('provisions and migrates the default workspace before it starts the server', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-'));
    await seedTestAmbrosioCheckout(home);
    let healthPolls = 0;
    const okFetch = vi.fn((input: string | URL | Request) => {
      const href = fetchUrl(input);
      if (/\/api\/v2\/ws\/[^/]+\/health$/.test(href)) {
        healthPolls += 1;
        if (healthPolls === 1) {
          return Promise.reject(
            Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
          );
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ status: 'ok', schemaVersion: '008', checks: [] }),
        } as Response);
      }
      return Promise.reject(new Error('unexpected'));
    }) as unknown as typeof fetch;
    const sql: string[] = [];
    const stdout: string[] = [];
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0, sql }),
      okFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const subs = recorded.map((entry) => composeSubcommand(entry));
    const postgresUpAt = subs.findIndex((sub) => sub[0] === 'up');
    const psqlAt = subs.findIndex((sub) => sub.includes('psql'));
    const infoAt = subs.findIndex((sub) => sub.includes('flyway') && sub.includes('info'));
    const migrateAt = subs.findIndex((sub) => sub.includes('flyway') && sub.includes('migrate'));
    const launcherAt = recorded.findIndex((entry) => entry.command === process.execPath);
    expect(subs[postgresUpAt]).toEqual(['up', '-d', 'postgres']);
    expect(psqlAt).toBeGreaterThan(postgresUpAt);
    expect(infoAt).toBeGreaterThan(psqlAt);
    expect(migrateAt).toBeGreaterThan(infoAt);
    expect(launcherAt).toBeGreaterThan(migrateAt);
    expect(subs[migrateAt]).toEqual(
      expect.arrayContaining([
        'run',
        '--rm',
        '--no-deps',
        '-e',
        'FLYWAY_URL=jdbc:postgresql://postgres:5432/ambrosio_ws_default',
      ]),
    );
    expect(sql.join('\n')).toContain('CREATE DATABASE "ambrosio_ws_default"');
    const store = ctx.secretStore('default');
    for (const role of [
      'ingest',
      'dream',
      'review',
      'meta',
      'read',
      'eval',
      'privacy',
      'app',
      'sqlro',
    ]) {
      expect(await store.has(`db.role.${role}`)).toEqual(ok(true));
    }
    const registry = JSON.parse(
      await readFile(path.join(home, 'supervisor', 'workspaces.json'), 'utf8'),
    ) as { defaultSlug: string; workspaces: { slug: string; databaseName: string }[] };
    expect(registry.defaultSlug).toBe('default');
    expect(registry.workspaces.map((entry) => entry.databaseName)).toEqual(['ambrosio_ws_default']);
    const payload = JSON.parse(stdout.join('')) as {
      status: string;
      workspaces: { slug: string; database: string }[];
    };
    expect(payload.status).toBe('running');
    expect(payload.workspaces).toEqual([
      expect.objectContaining({ slug: 'default', database: 'ambrosio_ws_default' }),
    ]);
    await rm(home, { recursive: true, force: true });
  });

  it('writes the compose environment file once, privately, and never prints it', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-env-'));
    await seedTestAmbrosioCheckout(home);
    const composeDir = path.join(home, DEFAULT_CORE_REPO_DIR);
    const envPath = path.join(composeDir, '.env');
    const run = async (): Promise<{ out: string; err: string }> => {
      const out: string[] = [];
      const errChunks: string[] = [];
      const ctx = fakeContext(
        dockerHandler({ flywayExit: 0 }),
        serverComesUpFetch(),
        {
          homeDir: home,
          config: () => Promise.resolve(testHomeConfig(home)),
          now: { now: () => new Date('2026-01-15T12:00:00.000Z') },
        },
        out,
        errChunks,
      );
      await runCli(['up', '--json'], [infraCommands], ctx);
      return { out: out.join(''), err: errChunks.join('') };
    };
    const first = await run();
    const created = await readFile(envPath, 'utf8');
    expect(created).toContain('AMBROSIO_DB_NAME=ambrosio_ws_default');
    expect(created).toMatch(/AMBROSIO_BOOTSTRAP_PASSWORD=[0-9a-f]{48}/);
    const { stat } = await import('node:fs/promises');
    expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    for (const line of created.split('\n')) {
      const value = line.split('=')[1];
      if (value !== undefined && /^[0-9a-f]{48}$/.test(value)) {
        expect(first.out + first.err).not.toContain(value);
      }
    }
    await run();
    expect(await readFile(envPath, 'utf8')).toBe(created);
    await rm(home, { recursive: true, force: true });
  });

  it('takes no dump when no migration is pending', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-nopending-'));
    await seedTestAmbrosioCheckout(home);
    const ctx = fakeContext(dockerHandler({ flywayExit: 0, pending: [] }), serverComesUpFetch(), {
      homeDir: home,
      config: () => Promise.resolve(testHomeConfig(home)),
    });
    const exit = await runCli(['up'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const subs = recorded.map((entry) => composeSubcommand(entry));
    expect(subs.some((sub) => sub.includes('backup'))).toBe(false);
    expect(subs.some((sub) => sub.includes('migrate'))).toBe(true);
    await rm(home, { recursive: true, force: true });
  });

  it('dumps into the workspace backup directory before it migrates a pending workspace', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-pending-'));
    await seedTestAmbrosioCheckout(home);
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0, pending: ['ambrosio_ws_default'] }),
      serverComesUpFetch(),
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
    );
    const exit = await runCli(['up'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const subs = recorded.map((entry) => composeSubcommand(entry));
    const infoAt = subs.findIndex((sub) => sub.includes('flyway') && sub.includes('info'));
    const backupAt = subs.findIndex((sub) => sub.includes('backup'));
    const migrateAt = subs.findIndex((sub) => sub.includes('migrate'));
    expect(backupAt).toBeGreaterThan(infoAt);
    expect(migrateAt).toBeGreaterThan(backupAt);
    const dumpCall = recorded[backupAt];
    const backupDir = path.join(home, 'workspaces', 'default', 'backups');
    expect(dumpCall?.env?.['AMBROSIO_BACKUP_DIR']).toBe(backupDir);
    expect(subs[backupAt]).toEqual(
      expect.arrayContaining(['-e', 'PGDATABASE=ambrosio_ws_default']),
    );
    expect((await readdir(backupDir)).length).toBe(1);
    await rm(home, { recursive: true, force: true });
  });

  it('keeps only the five newest dumps of the workspace database', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-prune-'));
    await seedTestAmbrosioCheckout(home);
    const backupDir = path.join(home, 'workspaces', 'default', 'backups');
    await mkdir(backupDir, { recursive: true });
    const old = [1, 2, 3, 4, 5, 6].map(
      (n) => `ambrosio-ambrosio_ws_default-2025010${n}T000000Z.dump`,
    );
    const unrelated = 'ambrosio-ambrosio_ws_other-20240101T000000Z.dump';
    for (const name of [...old, unrelated]) {
      await writeFile(path.join(backupDir, name), 'dump');
    }
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0, pending: ['ambrosio_ws_default'] }),
      serverComesUpFetch(),
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
    );
    const exit = await runCli(['up'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const remaining = (await readdir(backupDir)).sort();
    expect(remaining.filter((name) => name.includes('ambrosio_ws_default'))).toEqual([
      'ambrosio-ambrosio_ws_default-20250103T000000Z.dump',
      'ambrosio-ambrosio_ws_default-20250104T000000Z.dump',
      'ambrosio-ambrosio_ws_default-20250105T000000Z.dump',
      'ambrosio-ambrosio_ws_default-20250106T000000Z.dump',
      'ambrosio-ambrosio_ws_default-20260115T120001Z.dump',
    ]);
    expect(remaining).toContain(unrelated);
    await rm(home, { recursive: true, force: true });
  });

  it('does not migrate a workspace whose pre-migration dump fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-dump-fail-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0, pending: ['ambrosio_ws_default'], backupExit: 1 }),
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string; details?: { slug?: string } };
    expect(body.code).toBe('external_failed');
    expect(body.details?.slug).toBe('default');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((entry) => composeSubcommand(entry).includes('migrate'))).toBe(false);
    expect(recorded.some((entry) => entry.command === process.execPath)).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses to migrate when the migration state cannot be read', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-info-garbage-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const inner = dockerHandler({ flywayExit: 0 });
    const ctx = fakeContext(
      (req) => {
        const sub = composeSubcommand(req);
        if (sub[0] === 'run' && sub.includes('info')) {
          return { exitCode: 0, stdout: 'not json at all', stderr: '' };
        }
        return inner(req);
      },
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const subs = recorded.map((entry) => composeSubcommand(entry));
    expect(subs.some((sub) => sub.includes('migrate'))).toBe(false);
    expect(subs.some((sub) => sub.includes('backup'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('migrates each registered workspace and stops naming the one that fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-multi-'));
    await seedTestAmbrosioCheckout(home);
    await seedRegistry(home, 'alpha', [
      { slug: 'alpha', state: 'hibernated' },
      { slug: 'beta', state: 'hibernated' },
      { slug: 'gamma', state: 'archived' },
    ]);
    const stderr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 1, failMigrateFor: 'ambrosio_ws_beta' }),
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as {
      code: string;
      title: string;
      details?: { slug?: string; log?: string };
    };
    expect(body.code).toBe('external_failed');
    expect(body.title).toContain('beta');
    expect(body.details?.slug).toBe('beta');
    expect(body.details?.log).toContain('flyway error line');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const migrated = recorded
      .map((entry) => composeSubcommand(entry))
      .filter((sub) => sub.includes('migrate'))
      .map((sub) => flywayDatabase(sub));
    expect(migrated).toEqual(['ambrosio_ws_alpha', 'ambrosio_ws_beta']);
    expect(recorded.some((entry) => entry.command === process.execPath)).toBe(false);
    expect(
      recorded.some((entry) => composeSubcommand(entry).some((arg) => arg.includes('gamma'))),
    ).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses to start a second server when health is degraded and there is no tracked pid', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-foreign-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'degraded', schemaVersion: '008', checks: [] }),
      } as Response),
    ) as unknown as typeof fetch;
    let launched = false;
    const ctx = fakeContext(
      (req) => {
        if (req.command === process.execPath) {
          launched = true;
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    expect(launched).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses to start compose when the port answers 200 with an invalid health body and there is no tracked pid', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-foreign-invalid-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ unexpected: true }),
      } as Response),
    ) as unknown as typeof fetch;
    const composeUps: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.args.join(' ').includes('up -d')) {
          composeUps.push(req.args.join(' '));
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    expect(composeUps).toEqual([]);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses to run compose or flyway when the tracked server is alive but not healthy', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-unhealthy-tracked-'));
    await seedTestAmbrosioCheckout(home);
    await writeFile(path.join(home, 'server.pid'), '4242\n', { mode: 0o600 });
    const stderr: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'degraded', schemaVersion: '008', checks: [] }),
      } as Response),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'kill' && req.args[0] === '-0') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (req.command === 'ps' && req.args.includes('-o')) {
          return { exitCode: 0, stdout: 'node @ambrosio/server\n', stderr: '' };
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const composeSubs = recorded
      .filter((entry) => entry.args.includes('compose'))
      .map((entry) => composeSubcommand(entry));
    expect(composeSubs.some((sub) => sub[0] === 'up')).toBe(false);
    expect(composeSubs.some((sub) => sub.includes('flyway'))).toBe(false);
    expect(recorded.some((entry) => entry.command === process.execPath)).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('stops with a timeout when the wall-clock budget runs out before flyway runs', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-budget-'));
    await seedTestAmbrosioCheckout(home);
    let current = new Date('2026-01-01T00:00:00.000Z');
    const stderr: string[] = [];
    let jumped = false;
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const inner = dockerHandler({ flywayExit: 0 });
    const ctx = fakeContext(
      (req) => {
        const sub = composeSubcommand(req);
        if (sub.includes('psql') && !jumped) {
          jumped = true;
          current = new Date(current.getTime() + UP_TIMEOUT_MS + 1);
        }
        return inner(req);
      },
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        now: { now: () => current },
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string };
    expect(body.code).toBe('timeout');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((c) => c.command === process.execPath)).toBe(false);
    expect(recorded.some((c) => composeSubcommand(c).includes('migrate'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });
});

describe('down', () => {
  it('never passes -v or --volumes to docker compose', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-'));
    await seedTestAmbrosioCheckout(home);
    const ctx = fakeContext(
      (req) => {
        if (req.args.join(' ').includes('ps')) {
          return { exitCode: 0, stdout: 'abc\n', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      undefined,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
    );
    await runCli(['down'], [infraCommands], ctx);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((c) => composeSubcommand(c)[0] === 'stop')).toBe(true);
    for (const call of recorded) {
      if (call.command === 'docker') {
        expect(call.args).not.toContain('-v');
        expect(call.args).not.toContain('--volumes');
      }
    }
    await rm(home, { recursive: true, force: true });
  });

  it('reports not running when there is no pid file and compose has no containers', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-idle-'));
    await seedTestAmbrosioCheckout(home);
    const stdout: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.args.includes('ps')) {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (req.command === 'docker' && req.args.includes('stop')) {
          return { exitCode: 1, stdout: '', stderr: 'should not stop' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      undefined,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['down'], [infraCommands], ctx);
    expect(exit).toBe(0);
    expect(stdout.join('')).toContain('not running');
    const stopCalls = (ctx as CliContext & { recorded: RecordedExec[] }).recorded.filter((c) =>
      c.args.includes('stop'),
    );
    expect(stopCalls.length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });
});

async function seedBackupApiHome(home: string): Promise<void> {
  await mkdir(path.join(home, 'workspaces', 'default'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(home, 'workspaces', 'default', 'session-token'), 'token\n', {
    mode: 0o600,
  });
  await writeFile(
    path.join(home, 'config.yaml'),
    `version: 1
server:
  host: 127.0.0.1
  port: 8765
database:
  host: 127.0.0.1
  port: 5432
  name: ambrosio
  user: ambrosio_owner
workspace: default
codeRoot: /repo
packs:
  paths: []
runner:
  kind: cursor-cli
logging:
  level: info
`,
    { mode: 0o600 },
  );
}

describe('backup', () => {
  it('calls the workspace backups route, validates the response, and prints path id and createdAt', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-backup-path-'));
    await seedBackupApiHome(home);
    const backupPath = path.join(home, 'backups', 'db.dump');
    await mkdir(path.dirname(backupPath), { recursive: true });
    await writeFile(backupPath, 'dump-bytes', { mode: 0o600 });
    const backup: BackupResponse = {
      id: '11111111-1111-4111-8111-111111111111',
      path: backupPath,
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const href = fetchUrl(input);
      if (href.endsWith('/api/v2/ws/default/backups')) {
        return Promise.resolve(
          new Response(JSON.stringify(backup), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${href}`));
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      { homeDir: home },
      lines,
    );
    const exit = await runCli(['backup'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const joined = lines.join('');
    expect(joined).toContain(backup.path);
    expect(joined).toContain(backup.id);
    expect(joined).toContain(backup.createdAt);
    expect(joined).not.toContain('size:');
    expect(joined).not.toContain('hash:');
    await rm(home, { recursive: true, force: true });
  });

  it('prints the validated backup response as one object in json mode', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-backup-json-'));
    await seedBackupApiHome(home);
    const backupPath = path.join(home, 'backups', 'json.dump');
    await mkdir(path.dirname(backupPath), { recursive: true });
    await writeFile(backupPath, 'dump-bytes', { mode: 0o600 });
    const backup: BackupResponse = {
      id: '22222222-2222-4222-8222-222222222222',
      path: backupPath,
      sizeBytes: 10,
      sha256: 'b'.repeat(64),
      createdAt: '2026-01-02T00:00:00.000Z',
    };
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const href = fetchUrl(input);
      if (href.endsWith('/api/v2/ws/default/backups')) {
        return Promise.resolve(
          new Response(JSON.stringify(backup), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${href}`));
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      { homeDir: home },
      lines,
    );
    const exit = await runCli(['backup', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const payload = JSON.parse(lines.join('')) as BackupResponse;
    expect(payload.id).toBe(backup.id);
    expect(payload.path).toBe(backup.path);
    expect(payload.createdAt).toBe(backup.createdAt);
    await rm(home, { recursive: true, force: true });
  });

  it('fails with unavailable when the server cannot be reached', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-backup-down-'));
    await mkdir(path.join(home, 'workspaces', 'default'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(home, 'workspaces', 'default', 'session-token'), 'token\n', {
      mode: 0o600,
    });
    await writeFile(
      path.join(home, 'config.yaml'),
      `version: 1
server:
  host: 127.0.0.1
  port: 8765
database:
  host: 127.0.0.1
  port: 5432
  name: ambrosio
  user: ambrosio_owner
workspace: default
codeRoot: /repo
packs:
  paths: []
runner:
  kind: cursor-cli
logging:
  level: info
`,
      { mode: 0o600 },
    );
    const stderr: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig('/repo')),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['backup', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string; details?: { hint?: string } };
    expect(body.code).toBe('unavailable');
    expect(body.details?.hint).toContain('ambrosio up');
    await rm(home, { recursive: true, force: true });
  });
});

describe('backup without a session token', () => {
  it('reports unavailable with the up hint when the server never started', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-backup-no-token-'));
    await mkdir(home, { recursive: true, mode: 0o700 });
    const stderr: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig('/repo')),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['backup', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string; details?: { hint?: string } };
    expect(body.code).toBe('unavailable');
    expect(body.details?.hint).toContain('ambrosio up');
    await rm(home, { recursive: true, force: true });
  });
});

describe('restore', () => {
  it('refuses while the server is reachable, requires confirmation, and orders pg_dump before pg_restore', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });

    const healthyFetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'ok', schemaVersion: '008', checks: [] }),
      } as Response),
    ) as unknown as typeof fetch;
    const healthyErr: string[] = [];
    const healthyExit = await runCli(
      ['restore', dump, '--json'],
      [infraCommands],
      fakeContext(
        () => ({ exitCode: 0, stdout: '', stderr: '' }),
        healthyFetch,
        {
          homeDir: home,
          config: () => Promise.resolve(testHomeConfig(home)),
        },
        undefined,
        healthyErr,
      ),
    );
    expect(healthyExit).not.toBe(0);
    expect(healthyErr.join('')).toContain('precondition_failed');

    const order: string[] = [];
    const restoreErr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const execRestore = async (req: ExecRequest): Promise<ExecOutput> => {
      const joined = req.args.join(' ');
      if (joined.includes('pg_isready')) {
        return { exitCode: 0, stdout: 'accepting', stderr: '' };
      }
      if (joined.includes('pg_dump')) {
        order.push('pg_dump');
        expect(req.args).toContain('-d');
        expect(req.args).toContain('ambrosio');
        expect(req.args.some((arg) => /password|postgres(ql)?:\/\//i.test(arg))).toBe(false);
      }
      if (joined.includes('pg_restore')) {
        order.push('pg_restore');
        expect(req.stdinFileDescriptor).toEqual(expect.any(Number));
        expect(req.stdinFilePath).toBeUndefined();
        const execIndex = req.args.indexOf('exec');
        expect(req.args.slice(execIndex, execIndex + 4)).toEqual([
          'exec',
          '-T',
          'postgres',
          'pg_restore',
        ]);
        expect(req.args).toContain('--clean');
        expect(req.args).toContain('--if-exists');
        expect(req.args).toContain('--single-transaction');
        expect(req.args[req.args.length - 1]).toBe('ambrosio');
        expect(req.args.some((arg) => /password|postgres(ql)?:\/\//i.test(arg))).toBe(false);
      }
      const cpAt = req.args.indexOf('cp');
      if (cpAt >= 0 && req.args[0] === 'compose') {
        order.push('cp');
        const dest = req.args[cpAt + 2];
        if (typeof dest === 'string' && dest.endsWith('.dump.tmp')) {
          await mkdir(path.dirname(dest), { recursive: true });
          await writeFile(dest, 'x', { mode: 0o600 });
        }
      }
      if (joined.includes('up -d') && joined.includes('postgres')) {
        order.push('up_postgres');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const ctx = fakeContext(
      execRestore,
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        stdinCapable: true,
      },
      undefined,
      restoreErr,
    );
    const confirmExit = await runCli(['restore', dump, '--json'], [infraCommands], ctx);
    expect(confirmExit).not.toBe(0);
    expect(restoreErr.join('')).toContain('precondition_failed');
    restoreErr.length = 0;
    const exit2 = await runCli(['restore', dump, '--yes'], [infraCommands], ctx);
    expect(exit2, `exit=${exit2} err=${restoreErr.join('')} order=${order.join(',')}`).toBe(0);
    expect(order.indexOf('up_postgres')).toBeLessThan(order.indexOf('pg_dump'));
    expect(order.indexOf('pg_dump')).toBeLessThan(order.indexOf('pg_restore'));
    await rm(home, { recursive: true, force: true });
  });

  it('does not run pg_restore when the safety pg_dump fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-dump-fail-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });
    const calls: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      (req) => {
        const joined = req.args.join(' ');
        calls.push(joined);
        if (joined.includes('pg_isready')) {
          return { exitCode: 0, stdout: 'accepting', stderr: '' };
        }
        if (joined.includes('pg_dump')) {
          return { exitCode: 1, stdout: '', stderr: 'dump failed' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
    );
    const exit = await runCli(['restore', dump, '--yes'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(calls.some((c) => c.includes('pg_restore'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('stops the restore when the server becomes reachable while the confirmation prompt waits', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-late-server-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });
    const { Readable } = await import('node:stream');
    const stdin = new Readable({ read() {} });
    Object.assign(stdin, { isTTY: true });
    const stderr: string[] = [];
    const calls: string[] = [];
    let healthProbes = 0;
    const lateFetch = vi.fn(() => {
      healthProbes += 1;
      if (healthProbes === 1) {
        return Promise.reject(
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        );
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'ok', schemaVersion: '008', checks: [] }),
      } as Response);
    }) as unknown as typeof fetch;
    const ctx = fakeContext(
      (req) => {
        calls.push(req.args.join(' '));
        return { exitCode: 0, stdout: 'accepting', stderr: '' };
      },
      lateFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        stdin: stdin as unknown as NodeJS.ReadStream,
      },
      undefined,
      stderr,
    );
    const exitPromise = runCli(['restore', dump, '--json'], [infraCommands], ctx);
    stdin.push('yes\n');
    const exit = await exitPromise;
    expect(exit).not.toBe(0);
    expect(stderr.join('')).toContain('precondition_failed');
    expect(calls.some((c) => c.includes('pg_restore') || c.includes('pg_dump'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('returns cancelled when the interactive prompt is not answered with yes', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-cancel-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });
    const { Readable } = await import('node:stream');
    const stdin = new Readable({ read() {} });
    Object.assign(stdin, { isTTY: true });
    const stderr: string[] = [];
    let dockerAfterPrompt = false;
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => {
        dockerAfterPrompt = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        stdin: stdin as unknown as NodeJS.ReadStream,
      },
      undefined,
      stderr,
    );
    const exitPromise = runCli(['restore', dump, '--json'], [infraCommands], ctx);
    stdin.push('no\n');
    const exit = await exitPromise;
    expect(exit).not.toBe(0);
    expect(stderr.join('')).toContain('"code":"cancelled"');
    expect(dockerAfterPrompt).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('prints the safety backup path in human mode when pg_restore fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-fail-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });
    const stderr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      async (req) => {
        const joined = req.args.join(' ');
        if (joined.includes('pg_isready')) {
          return { exitCode: 0, stdout: 'accepting', stderr: '' };
        }
        if (joined.includes('pg_restore')) {
          return { exitCode: 1, stdout: '', stderr: 'restore failed' };
        }
        const cpAt = req.args.indexOf('cp');
        if (cpAt >= 0 && req.args[0] === 'compose') {
          const dest = req.args[cpAt + 2];
          if (typeof dest === 'string' && dest.endsWith('.dump.tmp')) {
            await mkdir(path.dirname(dest), { recursive: true });
            await writeFile(dest, 'x', { mode: 0o600 });
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['restore', dump, '--yes'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(stderr.join('')).toContain('safety backup kept at');
    expect(stderr.join('')).toContain(path.join(home, 'backups'));
    await rm(home, { recursive: true, force: true });
  });

  it('fails when the exec runner cannot stream stdin files', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-stdin-'));
    await seedTestAmbrosioCheckout(home);
    const dump = path.join(home, 'restore.dump');
    await writeFile(dump, 'dump', { mode: 0o600 });
    const stderr: string[] = [];
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      downFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        stdinCapable: false,
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['restore', dump, '--yes', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('unsupported');
    await rm(home, { recursive: true, force: true });
  });
});

describe('safetyBackup', () => {
  it('writes a 0600 file via temp rename, targets the configured database, and removes temp files on pg_dump failure', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-safety-'));
    const ctx = fakeContext((req) => {
      if (req.args.includes('pg_dump')) {
        expect(req.args).toContain('-d');
        expect(req.args).toContain('ambrosio');
        return { exitCode: 1, stdout: '', stderr: 'fail' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    Object.assign(ctx, { homeDir: home });
    const fail = await safetyBackup(ctx, composeFixture, 'ambrosio', 'ambrosio_owner');
    expect(fail.ok).toBe(false);
    if (!fail.ok) {
      expect(fail.error.code).toBe('external_failed');
    }
    const backupsDir = path.join(home, 'backups');
    const afterFail = await readdir(backupsDir).catch(() => [] as string[]);
    expect(afterFail.some((n) => n.endsWith('.tmp'))).toBe(false);

    const ctx2 = fakeContext(async (req) => {
      if (req.args.includes('pg_dump')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.args.includes('cp')) {
        const target = req.args.find((a) => a.endsWith('.dump.tmp'));
        if (target !== undefined) {
          await mkdir(path.dirname(target), { recursive: true });
          await rm(target, { force: true });
          await writeFile(target, 'x', { mode: 0o644 });
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    Object.assign(ctx2, { homeDir: home });
    const pass = await safetyBackup(ctx2, composeFixture, 'ambrosio', 'ambrosio_owner');
    expect(pass.ok).toBe(true);
    if (pass.ok) {
      const { stat } = await import('node:fs/promises');
      const st = await stat(pass.value.path);
      expect(st.mode & 0o777).toBe(0o600);
      const names = await readdir(backupsDir);
      expect(names.some((n) => n.endsWith('.tmp'))).toBe(false);
    }
    await rm(home, { recursive: true, force: true });
  });
});

describe('browserOpenerForPlatform', () => {
  it('uses open on darwin and xdg-open on linux', () => {
    expect(browserOpenerForPlatform('darwin')?.command).toBe('open');
    expect(browserOpenerForPlatform('linux')?.command).toBe('xdg-open');
    expect(browserOpenerForPlatform('win32')).toBeUndefined();
  });
});

describe('resolveComposeContext', () => {
  it('finds docker-compose.yml under codeRoot/ambrosio when codeRoot is the parent folder', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'amb-repo-root-'));
    const repo = path.join(parent, 'ambrosio');
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, DEFAULT_COMPOSE_FILE), 'services:\n', { mode: 0o644 });
    const ctx = fakeContext(() => ({ exitCode: 0, stdout: '', stderr: '' }));
    Object.assign(ctx, {
      config: () => Promise.resolve(testHomeConfig(parent)),
    });
    const resolved = await resolveComposeContext(ctx);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.repoRoot).toBe(repo);
      expect(resolved.value.composeFile).toBe(path.join(repo, DEFAULT_COMPOSE_FILE));
    }
    await rm(parent, { recursive: true, force: true });
  });
});

describe('resolveServerLauncherPath', () => {
  it('points at an existing launcher file', async () => {
    const resolved = resolveServerLauncherPath();
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      await access(resolved.value);
    }
  });

  it('resolves the launcher beside a dist-style bundle path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'amb-launcher-'));
    const launcher = path.join(dir, 'start-server-detached.mjs');
    await writeFile(launcher, 'export {}\n', 'utf8');
    const moduleUrl = pathToFileURL(path.join(dir, 'main.js')).href;
    const resolved = resolveServerLauncherPath(moduleUrl);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value).toBe(launcher);
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('returns precondition_failed when no launcher is present', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'amb-launcher-missing-'));
    const moduleUrl = pathToFileURL(path.join(dir, 'main.js')).href;
    const resolved = resolveServerLauncherPath(moduleUrl);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('precondition_failed');
    }
    await rm(dir, { recursive: true, force: true });
  });
});

const WORKSPACE_LIST = {
  items: [
    { slug: 'default', displayName: 'Default', isDefault: true, state: 'active', repoCount: 2 },
    { slug: 'beta', displayName: 'Beta', isDefault: false, state: 'hibernated', repoCount: 0 },
  ],
};

function statusFetch(health: string, workspaces?: Response): typeof fetch {
  return vi.fn((input: string | URL | Request) => {
    const href = fetchUrl(input);
    if (/\/api\/v2\/ws\/[^/]+\/health$/.test(href)) {
      return Promise.resolve(
        new Response(JSON.stringify({ status: health, schemaVersion: '008', checks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    if (href.endsWith('/api/v2/workspaces')) {
      return Promise.resolve(
        workspaces ??
          new Response(JSON.stringify(WORKSPACE_LIST), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
    }
    return Promise.reject(new Error(`unexpected fetch: ${href}`));
  });
}

describe('status', () => {
  it('prints compose, workspaces and server in json mode and exits non-zero when unhealthy', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-status-'));
    await seedTestAmbrosioCheckout(home);
    const sessionToken = await seedWorkspaceToken(home, 'default');
    const stdout: string[] = [];
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0 }),
      statusFetch('degraded'),
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['status', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      compose: { services: unknown[] };
      workspaces: { items: { slug: string; state: string; isDefault: boolean }[] };
      server: { reachable: boolean; status: string };
    };
    expect(Object.keys(payload).sort()).toEqual(['compose', 'server', 'workspaces']);
    expect(payload.compose.services).toEqual(expect.any(Array));
    expect(payload.workspaces.items.map((item) => [item.slug, item.state, item.isDefault])).toEqual(
      [
        ['default', 'active', true],
        ['beta', 'hibernated', false],
      ],
    );
    expect(payload.server).toEqual(
      expect.objectContaining({ reachable: true, status: 'degraded', schemaVersion: '008' }),
    );
    expect(stdout.join('')).not.toContain(sessionToken);
    await rm(home, { recursive: true, force: true });
  });

  it('reads workspace state from the supervisor route with the default workspace token', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-status-auth-'));
    await seedTestAmbrosioCheckout(home);
    const sessionToken = await seedWorkspaceToken(home, 'default');
    const seen: { href: string; authorization: string | null }[] = [];
    const inner = statusFetch('ok');
    const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        href: fetchUrl(input),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return inner(input, init);
    }) as typeof fetch;
    const ctx = fakeContext(dockerHandler({ flywayExit: 0 }), fetchFn, {
      homeDir: home,
      config: () => Promise.resolve(testHomeConfig(home)),
    });
    const exit = await runCli(['status', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    expect(seen.find((entry) => entry.href.endsWith('/api/v2/workspaces'))).toEqual({
      href: 'http://127.0.0.1:3000/api/v2/workspaces',
      authorization: `Bearer ${sessionToken}`,
    });
    await rm(home, { recursive: true, force: true });
  });

  it('prints compose, workspace and server sections in human mode', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-status-human-'));
    await seedTestAmbrosioCheckout(home);
    await seedWorkspaceToken(home, 'default');
    const stdout: string[] = [];
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0 }),
      statusFetch('ok'),
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['status'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('Workspace');
    expect(text).toContain('beta');
    expect(text).toContain('hibernated');
    expect(text).toContain('Server:');
    await rm(home, { recursive: true, force: true });
  });

  it('reports the workspace list as unavailable when the session token is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-status-no-token-'));
    await seedTestAmbrosioCheckout(home);
    const stdout: string[] = [];
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0 }),
      statusFetch('ok'),
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      stdout,
    );
    const exit = await runCli(['status', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const payload = JSON.parse(stdout.join('')) as { workspaces: { error: string } };
    expect(payload.workspaces).toEqual({ error: 'unavailable' });
    await rm(home, { recursive: true, force: true });
  });

  it('still reports server health when the compose file is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-status-no-compose-'));
    const stdout: string[] = [];
    const fetchMock = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      {
        homeDir: home,
        env: { HOME: '/tmp/fake-home', AMBROSIO_COMPOSE_FILE: path.join(home, 'missing.yml') },
      },
      stdout,
    );
    const exit = await runCli(['status', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      compose: { services: unknown[]; error: string };
      workspaces: { error: string };
      server: { reachable: boolean };
    };
    expect(Object.keys(payload).sort()).toEqual(['compose', 'server', 'workspaces']);
    expect(payload.compose.error).toBe('precondition_failed');
    expect(payload.workspaces).toEqual({ error: 'unavailable' });
    expect(payload.server.reachable).toBe(false);
    await rm(home, { recursive: true, force: true });
  });
});

describe('docker and compose preconditions', () => {
  it('refuses up before Compose when the server URL is invalid', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-bad-url-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'docker' && req.args[0] === 'version') {
          return { exitCode: 0, stdout: 'Docker', stderr: '' };
        }
        throw new Error('docker should not run');
      },
      vi.fn(() => Promise.reject(new Error('should not fetch'))),
      {
        homeDir: home,
        testEnv: { AMBROSIO_SERVER_URL: 'http://evil.example.com' },
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('forbidden');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((c) => composeSubcommand(c)[0] === 'up')).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('returns unavailable when docker version fails during up', async () => {
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 1, stdout: '', stderr: 'no docker' }),
      vi.fn() as typeof fetch,
      {},
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(stderr.join('')).toContain('unavailable');
  });

  it('returns precondition_failed when AMBROSIO_COMPOSE_FILE is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-missing-compose-'));
    const stderr: string[] = [];
    const missingCompose = path.join(home, 'nope-docker-compose.yml');
    const downFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: 'Docker', stderr: '' }),
      downFetch,
      {
        homeDir: home,
        testEnv: { AMBROSIO_COMPOSE_FILE: missingCompose },
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { detail: string; details?: { path?: string } };
    expect(body.detail).toContain('Compose file not found');
    expect(body.details?.path).toBe(missingCompose);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((r) => composeSubcommand(r)[0] === 'up')).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('stops the server and reports timeout when health never becomes ok', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-health-timeout-'));
    await seedTestAmbrosioCheckout(home);
    let nowMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const stderr: string[] = [];
    const killArgs: string[] = [];
    let serverStarted = false;
    const fetchMock = vi.fn(() => {
      if (!serverStarted) {
        return Promise.reject(
          Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
        );
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'degraded', schemaVersion: '008', checks: [] }),
      } as Response);
    }) as unknown as typeof fetch;
    const ctx = fakeContext(
      async (req) => {
        if (req.command === process.execPath) {
          serverStarted = true;
          await writeFile(path.join(home, 'server.pid'), '4242\n');
        }
        if (req.command === 'kill') {
          killArgs.push(req.args.join(' '));
        }
        if (req.command === 'ps' && req.args.includes('-o')) {
          return { exitCode: 0, stdout: '@ambrosio/server\n', stderr: '' };
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        now: { now: () => new Date(nowMs) },
        sleep: () => {
          if (serverStarted) {
            nowMs += UP_TIMEOUT_MS;
          }
          return Promise.resolve();
        },
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('timeout');
    expect(killArgs.some((args) => args.includes('-TERM') && args.includes('-'))).toBe(true);
    await rm(home, { recursive: true, force: true });
  });

  it('mentions the process group when stopping the server fails after a health timeout', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-stop-fail-'));
    await seedTestAmbrosioCheckout(home);
    let nowMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const stderr: string[] = [];
    let serverStarted = false;
    const fetchMock = vi.fn(() => {
      if (!serverStarted) {
        return Promise.reject(
          Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
        );
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'degraded', schemaVersion: '008', checks: [] }),
      } as Response);
    }) as unknown as typeof fetch;
    const ctx = fakeContext(
      async (req) => {
        if (req.command === process.execPath) {
          serverStarted = true;
          await writeFile(path.join(home, 'server.pid'), '4242\n');
        }
        if (req.command === 'kill' && req.args[0] === '-TERM') {
          return { exitCode: 1, stdout: '', stderr: 'fail' };
        }
        if (req.command === 'ps' && req.args.includes('-o')) {
          return { exitCode: 0, stdout: '@ambrosio/server\n', stderr: '' };
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
        now: { now: () => new Date(nowMs) },
        sleep: () => {
          if (serverStarted) {
            nowMs += UP_TIMEOUT_MS;
          }
          return Promise.resolve();
        },
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as {
      details?: { hint?: string; serverStopFailed?: string };
    };
    expect(body.details?.serverStopFailed).toBe('external_failed');
    expect(body.details?.hint).toContain('process group');
    await rm(home, { recursive: true, force: true });
  });
});

describe('server entry guard', () => {
  it('fails up with precondition_failed when the server build output is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-no-server-entry-'));
    const repo = path.join(home, DEFAULT_CORE_REPO_DIR);
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, DEFAULT_COMPOSE_FILE), 'services:\n', { mode: 0o644 });
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'ambrosio' }), 'utf8');
    const stderr: string[] = [];
    const unreachableFetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })),
    ) as unknown as typeof fetch;
    const ctx = fakeContext(
      dockerHandler({ flywayExit: 0 }),
      unreachableFetch,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['up', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    const body = JSON.parse(stderr.join('')) as {
      title?: string;
      details?: { hint?: string; path?: string };
    };
    expect(body.title).toContain('build output');
    expect(body.details?.hint).toContain('dist/main.js');
    expect(body.details?.path).toContain('dist/main.js');
    await rm(home, { recursive: true, force: true });
  });
});

describe('up --dev', () => {
  it('passes dev=true to the server launcher', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-up-dev-'));
    await seedTestAmbrosioCheckout(home);
    let devFlag: string | undefined;
    let healthPolls = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const href = fetchUrl(input);
      if (/\/api\/v2\/ws\/[^/]+\/health$/.test(href)) {
        healthPolls += 1;
        if (healthPolls < 2) {
          return Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ status: 'ok', schemaVersion: '008', checks: [] }),
        } as Response);
      }
      return Promise.reject(new Error('unexpected'));
    }) as unknown as typeof fetch;
    const ctx = fakeContext(
      (req) => {
        if (req.command === process.execPath) {
          devFlag = req.args.at(-2);
        }
        return dockerHandler({ flywayExit: 0 })(req);
      },
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
    );
    const exit = await runCli(['up', '--dev'], [infraCommands], ctx);
    expect(exit).toBe(0);
    expect(devFlag).toBe('true');
    await rm(home, { recursive: true, force: true });
  });
});

describe('down failures', () => {
  it('fails when the compose file override is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-missing-compose-'));
    const stderr: string[] = [];
    const missingCompose = path.join(home, 'missing-compose.yml');
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      undefined,
      {
        homeDir: home,
        testEnv: { AMBROSIO_COMPOSE_FILE: missingCompose },
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['down', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    await rm(home, { recursive: true, force: true });
  });

  it('fails when docker compose ps -q errors', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-ps-fail-'));
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    const ctx = fakeContext(
      (req) => {
        const sub = composeSubcommand(req);
        if (sub[0] === 'ps' && sub[1] === '-q') {
          return { exitCode: 1, stdout: '', stderr: 'ps failed' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      undefined,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['down', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('external_failed');
    await rm(home, { recursive: true, force: true });
  });

  it('exits non-zero when docker compose stop fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-stop-'));
    await writeFile(path.join(home, 'server.pid'), '4242\n', { mode: 0o600 });
    await seedTestAmbrosioCheckout(home);
    const stderr: string[] = [];
    let serverGone = false;
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'kill' && req.args[0] === '-TERM') {
          serverGone = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (req.command === 'kill' && req.args[0] === '-0') {
          return { exitCode: serverGone ? 1 : 0, stdout: '', stderr: '' };
        }
        if (req.command === 'kill') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (req.command === 'ps' && req.args.includes('-o')) {
          return { exitCode: 0, stdout: '@ambrosio/server\n', stderr: '' };
        }
        if (req.args.includes('ps')) {
          return { exitCode: 0, stdout: 'cid\n', stderr: '' };
        }
        if (req.args.includes('stop')) {
          return { exitCode: 2, stdout: '', stderr: 'stop failed' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      undefined,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['down', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(stderr.join('')).toContain('external_failed');
    await rm(home, { recursive: true, force: true });
  });

  it('sends KILL when the detached server ignores SIGTERM', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-kill-'));
    await writeFile(path.join(home, 'server.pid'), '4242\n', { mode: 0o600 });
    const killSignals: string[] = [];
    let killed = false;
    const ctx = fakeContext((req) => {
      if (req.command === 'kill' && req.args[0] === '-TERM') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'kill' && req.args[0] === '-KILL') {
        killed = true;
        killSignals.push('-KILL');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'kill' && req.args[0] === '-0') {
        const target = req.args[1];
        if (typeof target === 'string' && target.startsWith('-')) {
          return { exitCode: killed ? 1 : 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'ps' && req.args.includes('-o')) {
        return { exitCode: 0, stdout: '@ambrosio/server\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    Object.assign(ctx, { homeDir: home });
    const stop = await stopServerProcess(ctx);
    expect(stop.ok).toBe(true);
    expect(killSignals).toContain('-KILL');
    await rm(home, { recursive: true, force: true });
  });

  it('sends KILL to the process group when the leader exits but a child keeps listening', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-down-group-'));
    await writeFile(path.join(home, 'server.pid'), '4242\n', { mode: 0o600 });
    const probes: string[] = [];
    let killed = false;
    let termSent = false;
    const ctx = fakeContext((req) => {
      if (req.command === 'kill' && req.args[0] === '-0') {
        const target = req.args[1] ?? '';
        probes.push(target);
        if (target.startsWith('-')) {
          return { exitCode: killed ? 1 : 0, stdout: '', stderr: '' };
        }
        return { exitCode: termSent ? 1 : 0, stdout: '', stderr: '' };
      }
      if (req.command === 'kill' && req.args[0] === '-TERM') {
        termSent = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'kill' && req.args[0] === '-KILL') {
        killed = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'kill') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.command === 'ps') {
        return { exitCode: 0, stdout: '@ambrosio/server\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    Object.assign(ctx, { homeDir: home });
    const stop = await stopServerProcess(ctx);
    expect(stop.ok).toBe(true);
    expect(probes.some((p) => p.startsWith('-'))).toBe(true);
    expect(killed).toBe(true);
    await rm(home, { recursive: true, force: true });
  });
});

describe('restore path validation', () => {
  it('rejects a missing backup before any docker call', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-missing-'));
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      vi.fn(() => Promise.reject(new Error('down'))),
      { homeDir: home, config: () => Promise.resolve(testHomeConfig(home)) },
      undefined,
      stderr,
    );
    const missing = path.join(home, 'nope.dump');
    const exit = await runCli(['restore', missing, '--yes', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('not_found');
    expect((ctx as CliContext & { recorded: RecordedExec[] }).recorded.length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('rejects a directory path and traversal before docker', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-bad-'));
    await mkdir(home, { recursive: true });
    const dir = path.join(home, 'backup-dir');
    await mkdir(dir);
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      vi.fn(() => Promise.reject(new Error('down'))),
      { homeDir: home, config: () => Promise.resolve(testHomeConfig(home)) },
      undefined,
      stderr,
    );
    const exitDir = await runCli(['restore', dir, '--yes', '--json'], [infraCommands], ctx);
    expect(exitDir).not.toBe(0);
    expect(problemCode(stderr)).toBe('validation_failed');
    const nested = path.join(home, 'nested', 'x.dump');
    await mkdir(path.dirname(nested), { recursive: true });
    stderr.length = 0;
    const exitTraversal = await runCli(
      ['restore', '../evil.dump', '--yes', '--json'],
      [infraCommands],
      ctx,
    );
    expect(exitTraversal).not.toBe(0);
    expect(problemCode(stderr)).toBe('validation_failed');
    expect((ctx as CliContext & { recorded: RecordedExec[] }).recorded.length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('rejects a symbolic link to a dump file', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-symlink-'));
    const target = path.join(home, 'real.dump');
    await writeFile(target, 'd', { mode: 0o600 });
    const link = path.join(home, 'via-link.dump');
    await symlink(target, link);
    const resolved = await resolveRestorePath(link);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('validation_failed');
    }
    await rm(home, { recursive: true, force: true });
  });
});

describe('restore guard', () => {
  it('refuses restore when the server URL is invalid', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-bad-url-'));
    const dump = path.join(home, 'x.dump');
    await writeFile(dump, 'd', { mode: 0o600 });
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      vi.fn(() => Promise.reject(new Error('should not fetch'))),
      {
        homeDir: home,
        testEnv: { AMBROSIO_SERVER_URL: 'http://evil.example.com' },
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['restore', dump, '--yes', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    expect((ctx as CliContext & { recorded: RecordedExec[] }).recorded.length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses restore when health returns HTTP 200 with a non-JSON body', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-bad-json-'));
    const dump = path.join(home, 'x.dump');
    await writeFile(dump, 'd', { mode: 0o600 });
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.reject(new Error('not json')),
      } as Response),
    ) as unknown as typeof fetch;
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const exit = await runCli(['restore', dump, '--yes', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('precondition_failed');
    expect((ctx as CliContext & { recorded: RecordedExec[] }).recorded.length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('refuses restore when health returns a non-2xx response', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-restore-503-'));
    const dump = path.join(home, 'x.dump');
    await writeFile(dump, 'd', { mode: 0o600 });
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 503,
        json: () => Promise.resolve({}),
      } as Response),
    ) as unknown as typeof fetch;
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchMock,
      {
        homeDir: home,
        config: () => Promise.resolve(testHomeConfig(home)),
      },
      undefined,
      stderr,
    );
    const probe = await probePublicHealth(ctx);
    expect(probe.kind).toBe('reachable');
    const exit = await runCli(['restore', dump, '--yes', '--json'], [infraCommands], ctx);
    expect(stderr.join('')).toContain('precondition_failed');
    expect(exit).not.toBe(0);
    await rm(home, { recursive: true, force: true });
  });
});

const EXCHANGE_TOKEN = `default.${'A'.repeat(43)}`;

async function seedWorkspaceToken(home: string, slug: string): Promise<string> {
  const dir = path.join(home, 'workspaces', slug);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = `session-${slug}-token-value`;
  await writeFile(path.join(dir, 'session-token'), `${token}\n`, { mode: 0o600 });
  return token;
}

type OpenFetch = {
  readonly fetch: typeof fetch;
  readonly calls: { method: string; href: string; authorization?: string; csrf?: string }[];
};

function openFetch(options?: {
  readonly health?: string;
  readonly exchange?: Response;
}): OpenFetch {
  const calls: OpenFetch['calls'] = [];
  const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const href = fetchUrl(input);
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      href,
      authorization: headers.get('authorization') ?? undefined,
      csrf: headers.get('x-ambrosio-csrf') ?? undefined,
    });
    if (/\/api\/v2\/ws\/[^/]+\/health$/.test(href)) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ status: options?.health ?? 'ok', schemaVersion: '008', checks: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (href.endsWith('/session/exchange-token')) {
      return Promise.resolve(
        options?.exchange ??
          new Response(
            JSON.stringify({
              exchangeToken: EXCHANGE_TOKEN,
              expiresAt: '2026-01-15T12:02:00.000Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
    }
    return Promise.reject(new Error(`unexpected fetch: ${href}`));
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, calls };
}

describe('open', () => {
  it('requests an exchange token on the workspace route and opens the console with it in the URL fragment only', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-'));
    const sessionToken = await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn, calls } = openFetch();
    const outChunks: string[] = [];
    const redirectBodies: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'open') {
          redirectBodies.push(readFileSync(req.args[0] ?? '', 'utf8'));
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      fetchFn,
      {
        homeDir: home,
        platform: 'darwin',
        config: () => Promise.resolve(testHomeConfig('/repo')),
      },
      outChunks,
    );
    const exit = await runCli(['open', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const exchange = calls.find((call) => call.href.endsWith('/session/exchange-token'));
    expect(exchange).toEqual({
      method: 'POST',
      href: 'http://127.0.0.1:3000/api/v2/ws/default/session/exchange-token',
      authorization: `Bearer ${sessionToken}`,
      csrf: 'cli',
    });
    const combined = outChunks.join('');
    expect(combined).not.toContain(EXCHANGE_TOKEN);
    expect(combined).not.toContain(sessionToken);
    expect(JSON.parse(combined)).toEqual({
      url: 'http://127.0.0.1:3000/ws/default/',
      workspace: 'default',
      browser: true,
    });
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    const opener = recorded.find((c) => c.command === 'open');
    expect(opener?.args).toHaveLength(1);
    expect(opener?.args[0]?.endsWith(BROWSER_OPEN_REDIRECT_FILE)).toBe(true);
    expect(opener?.args[0]).not.toContain(EXCHANGE_TOKEN);
    expect(redirectBodies).toHaveLength(1);
    expect(redirectBodies[0]).toContain(
      `http://127.0.0.1:3000/ws/default/#token=${encodeURIComponent(EXCHANGE_TOKEN)}`,
    );
    await expect(access(path.join(home, BROWSER_OPEN_REDIRECT_FILE))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(home, { recursive: true, force: true });
  });

  it('removes a stale redirect page before it writes a new one', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-stale-'));
    await seedWorkspaceToken(home, 'default');
    const redirectPath = path.join(home, BROWSER_OPEN_REDIRECT_FILE);
    await writeFile(redirectPath, '<html>stale</html>', { mode: 0o600 });
    const { fetch: fetchFn } = openFetch();
    const bodies: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'xdg-open') {
          bodies.push(readFileSync(req.args[0] ?? '', 'utf8'));
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      fetchFn,
      { homeDir: home, platform: 'linux', config: () => Promise.resolve(testHomeConfig('/repo')) },
    );
    const exit = await runCli(['open'], [infraCommands], ctx);
    expect(exit).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain('stale');
    await expect(access(redirectPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(home, { recursive: true, force: true });
  });

  it('opens the workspace named by --workspace with that workspace token', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-ws-'));
    await seedWorkspaceToken(home, 'default');
    const betaToken = await seedWorkspaceToken(home, 'beta');
    const { fetch: fetchFn, calls } = openFetch();
    const stdout: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchFn,
      { homeDir: home, platform: 'darwin', config: () => Promise.resolve(testHomeConfig('/repo')) },
      stdout,
    );
    const exit = await runCli(['--workspace', 'beta', 'open', '--json'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const exchange = calls.find((call) => call.href.endsWith('/session/exchange-token'));
    expect(exchange?.href).toBe('http://127.0.0.1:3000/api/v2/ws/beta/session/exchange-token');
    expect(exchange?.authorization).toBe(`Bearer ${betaToken}`);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      url: 'http://127.0.0.1:3000/ws/beta/',
      workspace: 'beta',
    });
    await rm(home, { recursive: true, force: true });
  });

  it('prints the console URL without the token when the platform has no browser opener', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-unsupported-'));
    await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn } = openFetch();
    const outChunks: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchFn,
      { homeDir: home, platform: 'win32', config: () => Promise.resolve(testHomeConfig('/repo')) },
      outChunks,
    );
    const exit = await runCli(['open'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const text = outChunks.join('');
    expect(text).toContain('http://127.0.0.1:3000/ws/default/');
    expect(text).not.toContain(EXCHANGE_TOKEN);
    expect(text).not.toContain('#token=');
    await rm(home, { recursive: true, force: true });
  });
});

describe('open failures', () => {
  it('does not request an exchange token when server base resolution fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-base-fail-'));
    await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn, calls } = openFetch();
    const ctx = fakeContext(() => ({ exitCode: 0, stdout: '', stderr: '' }), fetchFn, {
      homeDir: home,
      config: () => Promise.resolve(testHomeConfig('/repo')),
      resolvedServerBase: () => Promise.resolve(err(appError('unavailable', 'no server url'))),
    });
    const exit = await runCli(['open', '--json'], [infraCommands], ctx);
    expect(exit).toBe(1);
    expect(calls.some((call) => call.href.endsWith('/session/exchange-token'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('fails unavailable with the up hint when the workspace session token is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-no-token-'));
    await mkdir(home, { recursive: true, mode: 0o700 });
    const { fetch: fetchFn } = openFetch();
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchFn,
      { homeDir: home, config: () => Promise.resolve(testHomeConfig('/repo')) },
      undefined,
      stderr,
    );
    const exit = await runCli(['open', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string; details?: { hint?: string } };
    expect(body.code).toBe('unavailable');
    expect(body.details?.hint).toContain('ambrosio up');
    await rm(home, { recursive: true, force: true });
  });

  it('fails unavailable when the server is down without launching a browser', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-down-'));
    await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn, calls } = openFetch({ health: 'down' });
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchFn,
      { homeDir: home, config: () => Promise.resolve(testHomeConfig('/repo')) },
      undefined,
      stderr,
    );
    const exit = await runCli(['open', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string; details?: { hint?: string } };
    expect(body.code).toBe('unavailable');
    expect(body.details?.hint).toContain('ambrosio up');
    expect(calls.some((call) => call.href.endsWith('/session/exchange-token'))).toBe(false);
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((c) => c.command === 'open' || c.command === 'xdg-open')).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('launches no browser when the server rejects the exchange request', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-rejected-'));
    await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn } = openFetch({
      exchange: new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          detail: 'Forbidden',
          code: 'forbidden',
        }),
        { status: 403, headers: { 'content-type': 'application/problem+json' } },
      ),
    });
    const stderr: string[] = [];
    const ctx = fakeContext(
      () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetchFn,
      { homeDir: home, platform: 'darwin', config: () => Promise.resolve(testHomeConfig('/repo')) },
      undefined,
      stderr,
    );
    const exit = await runCli(['open', '--json'], [infraCommands], ctx);
    expect(exit).not.toBe(0);
    expect(problemCode(stderr)).toBe('forbidden');
    const recorded = (ctx as CliContext & { recorded: RecordedExec[] }).recorded;
    expect(recorded.some((c) => c.command === 'open')).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('prints the console URL without the token when the browser opener fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-open-fallback-'));
    await seedWorkspaceToken(home, 'default');
    const { fetch: fetchFn } = openFetch();
    const stdout: string[] = [];
    const ctx = fakeContext(
      (req) => {
        if (req.command === 'open' || req.command === 'xdg-open') {
          return { exitCode: 1, stdout: '', stderr: 'fail' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      fetchFn,
      { homeDir: home, config: () => Promise.resolve(testHomeConfig('/repo')) },
      stdout,
    );
    const exit = await runCli(['open'], [infraCommands], ctx);
    expect(exit).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('http://127.0.0.1:3000/ws/default/');
    expect(text).not.toContain(EXCHANGE_TOKEN);
    await expect(access(path.join(home, BROWSER_OPEN_REDIRECT_FILE))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(home, { recursive: true, force: true });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
