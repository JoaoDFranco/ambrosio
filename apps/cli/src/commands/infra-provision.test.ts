// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SECRET_NAME_PATTERN } from '@ambrosio/adapters/secrets';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { WORKSPACE_DIRS, workspaceRolePlan, type WorkspaceSlug } from '@ambrosio/schemas';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { createCliHarness, createMemorySecretStore } from '../testing/cli-harness.js';

import {
  BOOTSTRAP_ROLE,
  OWNER_ROLE,
  SCRAM_ITERATIONS,
  buildRegistryEntry,
  createPsqlTransport,
  ensureComposeEnvFile,
  ensureWorkspaceDatabase,
  ensureWorkspaceRoot,
  generateRolePassword,
  provisionWorkspaceRoles,
  quoteIdentifier,
  quoteLiteral,
  readWorkspaceRegistry,
  scramSha256Verifier,
  sqlSlug,
  workspaceBackupDir,
  workspaceDatabaseName,
  workspaceRegistryPath,
  workspaceRoot,
  writeWorkspaceRegistry,
  type SqlStatementRequest,
  type SqlTransport,
} from './infra-provision.js';

const ACME = 'acme' as WorkspaceSlug;
const DASHED = 'acme-co' as WorkspaceSlug;

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sequentialBytes(): (size: number) => Uint8Array {
  let counter = 0;
  return (size) => {
    counter += 1;
    return new Uint8Array(size).fill(counter % 256);
  };
}

type FakeServer = {
  readonly transport: SqlTransport;
  readonly statements: SqlStatementRequest[];
  readonly roles: Set<string>;
  readonly databases: Set<string>;
};

function fakeServer(options?: {
  readonly roles?: readonly string[];
  readonly databases?: readonly string[];
  readonly failure?: (request: SqlStatementRequest) => AppError | undefined;
}): FakeServer {
  const statements: SqlStatementRequest[] = [];
  const roles = new Set(options?.roles ?? []);
  const databases = new Set(options?.databases ?? []);
  const transport: SqlTransport = (request) => {
    statements.push(request);
    const failure = options?.failure?.(request);
    if (failure !== undefined) {
      return Promise.resolve(err(failure));
    }
    if (request.sql.startsWith('SELECT 1 FROM pg_database')) {
      const wanted = /datname = '([^']+)'/.exec(request.sql)?.[1] ?? '';
      return Promise.resolve(ok(databases.has(wanted) ? '1\n' : ''));
    }
    if (request.sql.startsWith('SELECT rolname FROM pg_roles')) {
      return Promise.resolve(ok([...roles].sort().join('\n')));
    }
    const created = /^CREATE ROLE "([^"]+)"/.exec(request.sql)?.[1];
    if (created !== undefined) {
      roles.add(created);
    }
    const createdDatabase = /^CREATE DATABASE "([^"]+)"/.exec(request.sql)?.[1];
    if (createdDatabase !== undefined) {
      databases.add(createdDatabase);
    }
    return Promise.resolve(ok(''));
  };
  return { transport, statements, roles, databases };
}

async function storedPassword(
  store: ReturnType<typeof createMemorySecretStore>,
  name: string,
): Promise<string> {
  const value = await store.get(name);
  if (!value.ok || value.value === null) {
    throw new Error(`no stored credential ${name}`);
  }
  return value.value.reveal();
}

describe('workspace naming', () => {
  it('maps dashes to underscores in the database name and the sql slug', () => {
    expect(sqlSlug(DASHED)).toBe('acme_co');
    expect(workspaceDatabaseName(DASHED)).toBe('ambrosio_ws_acme_co');
    expect(workspaceDatabaseName(ACME)).toBe('ambrosio_ws_acme');
  });

  it('keeps each workspace backup directory under its own workspace directory', () => {
    expect(workspaceBackupDir('/home/a', ACME)).toBe(
      path.join('/home/a', 'workspaces', 'acme', 'backups'),
    );
    expect(workspaceBackupDir('/home/a', DASHED)).not.toBe(workspaceBackupDir('/home/a', ACME));
    expect(workspaceRoot('/home/a', ACME)).toBe(path.join('/home/a', 'workspaces', 'acme'));
  });

  it('quotes identifiers and literals by doubling their quote characters', () => {
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
    expect(quoteLiteral("o'neil")).toBe("'o''neil'");
  });
});

describe('role passwords', () => {
  it('encodes 32 random bytes as base64url text', () => {
    const password = generateRolePassword(() => new Uint8Array(32).fill(255));
    expect(password).toBe(Buffer.alloc(32, 255).toString('base64url'));
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('builds a scram verifier whose server signature matches the published SCRAM-SHA-256 example', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    const verifier = scramSha256Verifier('pencil', salt, 4_096);
    const match = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(verifier);
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe('W22ZaJ0SNY7soEsUEjb6gQ==');
    const serverKey = Buffer.from(match?.[3] ?? '', 'base64');
    const authMessage = [
      'n=user,r=rOprNGfwEbeRWgbNEkqO',
      'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096',
      'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0',
    ].join(',');
    const signature = createHmac('sha256', serverKey).update(authMessage).digest('base64');
    expect(signature).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  });

  it('uses the default iteration count and the supplied salt', () => {
    const verifier = scramSha256Verifier('secret', new Uint8Array(16).fill(7));
    expect(
      verifier.startsWith(
        `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${Buffer.alloc(16, 7).toString('base64')}$`,
      ),
    ).toBe(true);
  });
});

describe('ensureWorkspaceDatabase', () => {
  it('creates the database as the migration role owner and then the three extensions inside it', async () => {
    const server = fakeServer();
    const result = await ensureWorkspaceDatabase({ slug: ACME, sql: server.transport });
    expect(result).toEqual(ok({ database: 'ambrosio_ws_acme', created: true }));
    expect(server.statements.map((statement) => statement.database)).toEqual([
      'postgres',
      'postgres',
      'ambrosio_ws_acme',
    ]);
    expect(server.statements[1]?.sql).toBe(
      `CREATE DATABASE "ambrosio_ws_acme" OWNER "${OWNER_ROLE}";\n`,
    );
    const extensions = server.statements[2]?.sql ?? '';
    for (const extension of ['pgcrypto', 'pg_trgm', 'vector']) {
      expect(extensions).toContain(`CREATE EXTENSION IF NOT EXISTS "${extension}";`);
    }
  });

  it('skips the create statement when the database already exists but still ensures the extensions', async () => {
    const server = fakeServer({ databases: ['ambrosio_ws_acme'] });
    const result = await ensureWorkspaceDatabase({ slug: ACME, sql: server.transport });
    expect(result).toEqual(ok({ database: 'ambrosio_ws_acme', created: false }));
    expect(server.statements.some((statement) => statement.sql.startsWith('CREATE DATABASE'))).toBe(
      false,
    );
    expect(server.statements.at(-1)?.sql).toContain('CREATE EXTENSION IF NOT EXISTS');
  });

  it('names the database when it cannot be created', async () => {
    const server = fakeServer({
      failure: (request) =>
        request.sql.startsWith('CREATE DATABASE')
          ? appError('external_failed', 'psql reported an error', { reason: 'ERROR: boom' })
          : undefined,
    });
    const result = await ensureWorkspaceDatabase({ slug: ACME, sql: server.transport });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('ambrosio_ws_acme');
      expect(result.error.details?.['reason']).toBe('psql reported an error');
    }
  });
});

describe('provisionWorkspaceRoles', () => {
  it('creates nine login roles whose passwords reach the database only as verifiers', async () => {
    const server = fakeServer();
    const secrets = createMemorySecretStore();
    const result = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: sequentialBytes(),
    });
    expect(result.ok).toBe(true);
    const plan = workspaceRolePlan(ACME);
    expect(plan.ok).toBe(true);
    if (!plan.ok || !result.ok) {
      return;
    }
    expect(result.value.roles.map((role) => role.state)).toEqual(Array(9).fill('created'));
    for (const entry of plan.value) {
      const password = await storedPassword(secrets, entry.credentialName);
      const statement = server.statements.find((candidate) =>
        candidate.sql.startsWith(`CREATE ROLE "${entry.loginName}" `),
      );
      expect(statement).toBeDefined();
      const verifier = /'(SCRAM-SHA-256\$[^']+)'/.exec(statement?.sql ?? '')?.[1];
      expect(verifier).toBeDefined();
      const parsed = /^SCRAM-SHA-256\$(\d+):([^$]+)\$/.exec(verifier ?? '');
      const salt = Buffer.from(parsed?.[2] ?? '', 'base64');
      expect(scramSha256Verifier(password, salt, Number(parsed?.[1]))).toBe(verifier);
      for (const request of server.statements) {
        expect(request.sql).not.toContain(password);
      }
    }
    expect(server.roles.size).toBe(9);
  });

  it('grants membership, a read-only default and connect rights to this workspace only', async () => {
    const server = fakeServer();
    await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets: createMemorySecretStore(),
      randomBytes: sequentialBytes(),
    });
    const script = server.statements.at(-1)?.sql ?? '';
    expect(script).toContain('GRANT "ambrosio_ingest" TO "ws_acme_ingest" WITH INHERIT TRUE;');
    expect(script).toContain('GRANT "ambrosio_sql_ro" TO "ws_acme_sql_ro" WITH INHERIT TRUE;');
    expect(script).toContain('ALTER ROLE "ws_acme_sql_ro" SET default_transaction_read_only = on;');
    expect(script).toContain('REVOKE CONNECT ON DATABASE "ambrosio_ws_acme" FROM PUBLIC;');
    expect(script).toContain(
      'REVOKE CONNECT ON DATABASE "ambrosio_ws_acme" FROM "ambrosio_app", "ambrosio_sql_ro";',
    );
    const grant =
      /GRANT CONNECT ON DATABASE "ambrosio_ws_acme" TO ([^;]+);/.exec(script)?.[1] ?? '';
    expect(grant.split(', ')).toHaveLength(9);
    expect(grant).not.toContain('ws_other_');
  });

  it('leaves roles alone when they exist and the keychain already holds their passwords', async () => {
    const server = fakeServer();
    const secrets = createMemorySecretStore();
    const random = sequentialBytes();
    await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: random,
    });
    const before = new Map(secrets.values);
    server.statements.length = 0;
    const second = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: random,
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.roles.map((role) => role.state)).toEqual(Array(9).fill('kept'));
    }
    expect(secrets.values).toEqual(before);
    expect(server.statements.some((request) => /^(CREATE|ALTER) ROLE/.test(request.sql))).toBe(
      false,
    );
  });

  it('resets the password of a role that exists without a keychain entry', async () => {
    const plan = workspaceRolePlan(ACME);
    if (!plan.ok) {
      throw new Error('role plan failed');
    }
    const server = fakeServer({ roles: plan.value.map((entry) => entry.loginName) });
    const secrets = createMemorySecretStore();
    const result = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: sequentialBytes(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.roles.map((role) => role.state)).toEqual(Array(9).fill('password_reset'));
    }
    const alters = server.statements.filter((request) =>
      request.sql.startsWith('ALTER ROLE "ws_acme_ingest" WITH LOGIN PASSWORD'),
    );
    expect(alters).toHaveLength(1);
    expect(secrets.values.size).toBe(9);
  });

  it('creates a role again with a fresh stored password when only a stale keychain entry remains', async () => {
    const server = fakeServer();
    const secrets = createMemorySecretStore();
    await secrets.set('db.role.ingest', 'stale-password');
    const result = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: sequentialBytes(),
    });
    expect(result.ok).toBe(true);
    expect(await storedPassword(secrets, 'db.role.ingest')).not.toBe('stale-password');
    expect(server.roles.has('ws_acme_ingest')).toBe(true);
  });

  it('keeps the stored password, names the role and converges on the next run when a create fails once', async () => {
    let failed = false;
    const server = fakeServer({
      failure: (request) => {
        if (!failed && request.sql.startsWith('CREATE ROLE "ws_acme_dream"')) {
          failed = true;
          return appError('external_failed', 'psql reported an error', { reason: 'ERROR: boom' });
        }
        return undefined;
      },
    });
    const secrets = createMemorySecretStore();
    const random = sequentialBytes();
    const first = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: random,
    });
    expect(first.ok).toBe(false);
    if (first.ok) {
      return;
    }
    expect(first.error.message).toContain('ws_acme_dream');
    expect(first.error.details?.['role']).toBe('ws_acme_dream');
    expect(String(first.error.details?.['hint'])).toContain('ambrosio up');
    const failedPassword = await storedPassword(secrets, 'db.role.dream');
    expect(server.roles.has('ws_acme_dream')).toBe(false);
    expect(server.roles.has('ws_acme_ingest')).toBe(true);

    const second = await provisionWorkspaceRoles({
      slug: ACME,
      sql: server.transport,
      secrets,
      randomBytes: random,
    });
    expect(second.ok).toBe(true);
    expect(server.roles.has('ws_acme_dream')).toBe(true);
    expect(await storedPassword(secrets, 'db.role.dream')).not.toBe(failedPassword);
    expect(secrets.values.size).toBe(9);
    if (second.ok) {
      expect(second.value.roles.find((role) => role.role === 'ingest')?.state).toBe('kept');
      expect(second.value.roles.find((role) => role.role === 'dream')?.state).toBe('created');
    }
  });

  it('rejects an invalid workspace slug before any statement runs', async () => {
    const server = fakeServer();
    const result = await provisionWorkspaceRoles({
      slug: 'Bad Slug',
      sql: server.transport,
      secrets: createMemorySecretStore(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(server.statements).toEqual([]);
  });

  it('uses credential names that the keychain accepts', () => {
    const plan = workspaceRolePlan(ACME);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      for (const entry of plan.value) {
        expect(entry.credentialName).toMatch(SECRET_NAME_PATTERN);
      }
    }
  });
});

describe('psql transport', () => {
  const compose = {
    composeFile: '/repo/docker-compose.yml',
    composeDir: '/repo',
    repoRoot: undefined,
  };

  it('sends the statements on standard input only and leaves nothing behind', async () => {
    const home = await tempDir('amb-psql-');
    const received: string[] = [];
    const harness = await createCliHarness({
      home,
      stdinCapable: true,
      exec: (req) => {
        if (req.stdinFileDescriptor !== undefined) {
          received.push(readFileSync(req.stdinFileDescriptor, 'utf8'));
        }
        return { exitCode: 0, stdout: '1\n', stderr: '' };
      },
    });
    const sql = 'CREATE ROLE "x" WITH LOGIN PASSWORD \'SCRAM-SHA-256$4096:c2FsdA==$a:b\';\n';
    const result = await createPsqlTransport(harness.ctx, compose)({ database: 'postgres', sql });
    expect(result).toEqual(ok('1\n'));
    expect(received).toEqual([sql]);
    const call = harness.execCalls[0];
    expect(call?.command).toBe('docker');
    expect(call?.args).toEqual([
      'compose',
      '-f',
      '/repo/docker-compose.yml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-X',
      '-q',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      BOOTSTRAP_ROLE,
      '-d',
      'postgres',
    ]);
    expect(call?.args.join(' ')).not.toContain('SCRAM');
    expect(Object.values(call?.env ?? {}).join(' ')).not.toContain('SCRAM');
    expect(await readdir(path.join(home, 'scratch'))).toEqual([]);
  });

  it('redacts a verifier from a failure reason', async () => {
    const home = await tempDir('amb-psql-fail-');
    const harness = await createCliHarness({
      home,
      stdinCapable: true,
      exec: () => ({
        exitCode: 3,
        stdout: '',
        stderr:
          'psql:<stdin>:1: ERROR:  role "x" already exists\nLINE 1: CREATE ROLE x PASSWORD \'SCRAM-SHA-256$4096:c2FsdA==$abc:def\'\n',
      }),
    });
    const result = await createPsqlTransport(
      harness.ctx,
      compose,
    )({
      database: 'postgres',
      sql: 'SELECT 1;\n',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(String(result.error.details?.['reason'])).toContain('already exists');
      expect(JSON.stringify(result.error)).not.toContain('SCRAM-SHA-256$');
    }
  });

  it('fails closed when the exec runner cannot stream a stdin descriptor', async () => {
    const home = await tempDir('amb-psql-unsupported-');
    const harness = await createCliHarness({ home, stdinCapable: false });
    const result = await createPsqlTransport(
      harness.ctx,
      compose,
    )({
      database: 'postgres',
      sql: 'SELECT 1;\n',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unsupported');
    }
    expect(harness.execCalls).toEqual([]);
  });
});

describe('compose environment file', () => {
  it('creates the file privately with generated passwords and never replaces an existing one', async () => {
    const dir = await tempDir('amb-compose-env-');
    const input = {
      composeDir: dir,
      home: '/home/a',
      databaseName: 'ambrosio_ws_acme',
      databasePort: 5432,
      randomBytes: sequentialBytes(),
    };
    const first = await ensureComposeEnvFile(input);
    expect(first).toEqual(ok({ created: true }));
    const target = path.join(dir, '.env');
    const written = await readFile(target, 'utf8');
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(written).toContain('AMBROSIO_DB_NAME=ambrosio_ws_acme');
    expect(written).toContain('AMBROSIO_DB_PORT=5432');
    expect(written).toContain('AMBROSIO_HOME=/home/a');
    for (const key of [
      'AMBROSIO_BOOTSTRAP_PASSWORD',
      'AMBROSIO_OWNER_PASSWORD',
      'AMBROSIO_APP_PASSWORD',
      'AMBROSIO_SQL_RO_PASSWORD',
    ]) {
      expect(written).toMatch(new RegExp(`^${key}=[0-9a-f]{48}$`, 'm'));
    }
    await writeFile(target, 'AMBROSIO_DB_NAME=mine\n', { mode: 0o600 });
    const second = await ensureComposeEnvFile(input);
    expect(second).toEqual(ok({ created: false }));
    expect(await readFile(target, 'utf8')).toBe('AMBROSIO_DB_NAME=mine\n');
  });
});

describe('workspace registry file', () => {
  it('reads a missing registry as an empty one', async () => {
    const home = await tempDir('amb-registry-empty-');
    const read = await readWorkspaceRegistry(home);
    expect(read).toEqual(ok({ version: 1, defaultSlug: null, workspaces: [] }));
  });

  it('writes the registry privately and reads it back unchanged', async () => {
    const home = await tempDir('amb-registry-');
    const entry = buildRegistryEntry({
      home,
      slug: DASHED,
      displayName: 'Acme Co',
      gitEmail: 'dev@example.invalid',
      repoRealpaths: ['/work/repo'],
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(entry.databaseName).toBe('ambrosio_ws_acme_co');
    expect(entry.root).toBe(workspaceRoot(home, DASHED));
    const registry = { version: 1 as const, defaultSlug: DASHED, workspaces: [entry] };
    const written = await writeWorkspaceRegistry(home, registry);
    expect(written.ok).toBe(true);
    const target = workspaceRegistryPath(home);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.dirname(target))).toEqual(['workspaces.json']);
    expect(await readWorkspaceRegistry(home)).toEqual(ok(registry));
  });

  it('refuses to read a registry that is not valid JSON or does not match its schema', async () => {
    const home = await tempDir('amb-registry-bad-');
    const target = workspaceRegistryPath(home);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, '{not json', { mode: 0o600 });
    const notJson = await readWorkspaceRegistry(home);
    expect(notJson.ok).toBe(false);
    await writeFile(target, JSON.stringify({ version: 2 }), { mode: 0o600 });
    const wrongShape = await readWorkspaceRegistry(home);
    expect(wrongShape.ok).toBe(false);
    if (!wrongShape.ok) {
      expect(wrongShape.error.code).toBe('validation_failed');
    }
  });

  it('refuses to write a registry that does not match its schema', async () => {
    const home = await tempDir('amb-registry-invalid-');
    const written = await writeWorkspaceRegistry(home, {
      version: 1,
      defaultSlug: 'Not A Slug',
      workspaces: [],
    });
    expect(written.ok).toBe(false);
    await expect(stat(workspaceRegistryPath(home))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates the workspace directory tree with owner-only permissions', async () => {
    const home = await tempDir('amb-root-');
    const root = await ensureWorkspaceRoot(home, ACME);
    expect(root).toEqual(ok(workspaceRoot(home, ACME)));
    for (const dir of WORKSPACE_DIRS) {
      expect((await stat(path.join(workspaceRoot(home, ACME), dir))).mode & 0o777).toBe(0o700);
    }
  });
});

describe('server startup path', () => {
  it('never imports the command line provisioning module', async () => {
    const serverSrc = new URL('../../../server/src/', import.meta.url);
    const offenders: string[] = [];
    async function walk(dir: URL): Promise<void> {
      const { readdir: list } = await import('node:fs/promises');
      for (const entry of await list(dir, { withFileTypes: true })) {
        const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
        if (entry.isDirectory()) {
          await walk(child);
          continue;
        }
        if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) {
          continue;
        }
        const text = await readFile(child, 'utf8');
        if (/infra-provision|@ambrosio\/cli/.test(text)) {
          offenders.push(entry.name);
        }
      }
    }
    await walk(serverSrc);
    expect(offenders).toEqual([]);
  });
});

const TEST_URL = process.env['AMBROSIO_TEST_DATABASE_URL'];
const BOOTSTRAP_PASSWORD = process.env['AMBROSIO_TEST_BOOTSTRAP_PASSWORD'];
const hasDatabase =
  TEST_URL !== undefined &&
  TEST_URL !== '' &&
  BOOTSTRAP_PASSWORD !== undefined &&
  BOOTSTRAP_PASSWORD !== '';

function hostPsql(
  user: string,
  password: string,
  database: string,
  sql: string,
): Result<string, AppError> {
  const url = new URL(TEST_URL ?? 'postgres://127.0.0.1:5432/postgres');
  const run = spawnSync(
    'psql',
    [
      '-X',
      '-q',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      url.hostname,
      '-p',
      url.port || '5432',
      '-U',
      user,
      '-d',
      database,
    ],
    {
      input: sql,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', PGPASSWORD: password, PGCONNECT_TIMEOUT: '10' },
    },
  );
  if (run.status !== 0) {
    return err(
      appError('external_failed', 'psql reported an error', {
        reason: (run.stderr || run.error?.message || 'psql did not run').trim(),
      }),
    );
  }
  return ok(run.stdout);
}

describe.skipIf(!hasDatabase)('provisioning against a real server', () => {
  const suffix = Math.random().toString(16).slice(2, 8);
  const first = `pa-${suffix}`;
  const second = `pb-${suffix}`;
  const statements: string[] = [];

  const transport: SqlTransport = (request) => {
    statements.push(request.sql);
    return Promise.resolve(
      hostPsql(BOOTSTRAP_ROLE, BOOTSTRAP_PASSWORD ?? '', request.database, request.sql),
    );
  };

  function scalar(database: string, sql: string): string {
    const result = hostPsql(BOOTSTRAP_ROLE, BOOTSTRAP_PASSWORD ?? '', database, sql);
    if (!result.ok) {
      throw new Error(String(result.error.details?.['reason']));
    }
    return result.value.trim();
  }

  async function provision(
    slug: WorkspaceSlug,
    secrets: ReturnType<typeof createMemorySecretStore>,
  ): Promise<void> {
    const database = await ensureWorkspaceDatabase({ slug, sql: transport });
    expect(database.ok).toBe(true);
    const roles = await provisionWorkspaceRoles({ slug, sql: transport, secrets });
    expect(roles.ok).toBe(true);
  }

  afterAll(() => {
    for (const slug of [first, second]) {
      hostPsql(
        BOOTSTRAP_ROLE,
        BOOTSTRAP_PASSWORD ?? '',
        'postgres',
        `DROP DATABASE IF EXISTS "${workspaceDatabaseName(slug)}" WITH (FORCE);\n`,
      );
      const plan = workspaceRolePlan(slug);
      if (plan.ok) {
        for (const entry of plan.value) {
          hostPsql(
            BOOTSTRAP_ROLE,
            BOOTSTRAP_PASSWORD ?? '',
            'postgres',
            `DROP ROLE IF EXISTS "${entry.loginName}";\n`,
          );
        }
      }
    }
  });

  it('creates a workspace database owned by the migration role with the three extensions', async () => {
    const secrets = createMemorySecretStore();
    await provision(first, secrets);
    const database = workspaceDatabaseName(first);
    expect(
      scalar(
        'postgres',
        `SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_database WHERE datname = '${database}';\n`,
      ),
    ).toBe(OWNER_ROLE);
    expect(
      scalar(
        database,
        "SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension WHERE extname IN ('pgcrypto','pg_trgm','vector');\n",
      ),
    ).toBe('pg_trgm,pgcrypto,vector');
    const again = await ensureWorkspaceDatabase({ slug: first, sql: transport });
    expect(again).toEqual(ok({ database, created: false }));
  });

  it('lets a workspace login role connect to its own database and refuses it on another workspace database', async () => {
    const firstSecrets = createMemorySecretStore();
    const secondSecrets = createMemorySecretStore();
    await provision(first, firstSecrets);
    await provision(second, secondSecrets);
    const login = `ws_${sqlSlug(first)}_ingest`;
    const password = await storedPassword(firstSecrets, 'db.role.ingest');
    const own = hostPsql(login, password, workspaceDatabaseName(first), 'SELECT 1;\n');
    expect(own).toEqual(ok('1\n'));
    const other = hostPsql(login, password, workspaceDatabaseName(second), 'SELECT 1;\n');
    expect(other.ok).toBe(false);
    if (!other.ok) {
      expect(String(other.error.details?.['reason'])).toContain('permission denied for database');
    }
    expect(
      scalar(
        'postgres',
        `SELECT has_database_privilege('${login}', '${workspaceDatabaseName(second)}', 'CONNECT');\n`,
      ),
    ).toBe('f');
    const readOnly = `ws_${sqlSlug(first)}_sql_ro`;
    const readOnlyPassword = await storedPassword(firstSecrets, 'db.role.sqlro');
    expect(
      hostPsql(
        readOnly,
        readOnlyPassword,
        workspaceDatabaseName(first),
        'SHOW default_transaction_read_only;\n',
      ),
    ).toEqual(ok('on\n'));
  });

  it('changes nothing when provisioning runs a second time', async () => {
    const secrets = createMemorySecretStore();
    await provision(first, secrets);
    const snapshot = (): string =>
      scalar(
        'postgres',
        `SELECT string_agg(r.rolname || ':' || coalesce(a.rolpassword, '') || ':' || coalesce(r.rolconfig::text, ''), E'\\n' ORDER BY r.rolname) FROM pg_authid a JOIN pg_roles r ON r.oid = a.oid WHERE r.rolname LIKE 'ws_${sqlSlug(first)}\\_%';\n`,
      ) +
      scalar(
        'postgres',
        `SELECT coalesce(datacl::text, '') FROM pg_database WHERE datname = '${workspaceDatabaseName(first)}';\n`,
      ) +
      scalar(
        'postgres',
        `SELECT count(*) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.member WHERE g.rolname LIKE 'ws_${sqlSlug(first)}\\_%';\n`,
      );
    const before = snapshot();
    const passwordsBefore = new Map(secrets.values);
    await provision(first, secrets);
    expect(snapshot()).toBe(before);
    expect(secrets.values).toEqual(passwordsBefore);
  });

  it('sends no plaintext password to the server', async () => {
    const firstSecrets = createMemorySecretStore();
    const secondSecrets = createMemorySecretStore();
    statements.length = 0;
    await provision(first, firstSecrets);
    await provision(second, secondSecrets);
    expect(statements.length).toBeGreaterThan(0);
    const passwords = [...firstSecrets.values.values(), ...secondSecrets.values.values()];
    expect(passwords.length).toBeGreaterThan(0);
    for (const password of passwords) {
      for (const sql of statements) {
        expect(sql).not.toContain(password);
      }
    }
  });
});
