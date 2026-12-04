// SPDX-License-Identifier: Apache-2.0
/**
 * Host-side workspace bootstrap: the compose `.env` file, the workspace database, its login roles
 * and keychain entries, and the registry entry. It runs only in the command line, never in the
 * server, and it talks to the database through the container the command line already drives, as
 * the container's bootstrap superuser over the local socket, so this process holds no database
 * password. Role passwords are generated here, stored in the workspace keychain first, and sent to
 * the database only as SCRAM-SHA-256 verifiers on standard input.
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SecretStore } from '@ambrosio/adapters/secrets';
import { appError, err, invariant, ok, toIso, type AppError, type Result } from '@ambrosio/kernel';
import {
  HOME_DIR_MODE,
  HOME_FILE_MODE,
  SUPERVISOR_REGISTRY_RELATIVE_PATH,
  WORKSPACE_DIRS,
  WORKSPACES_DIR,
  WorkspaceRegistrySchema,
  validate,
  workspaceRolePlan,
  type WorkspaceRegistry,
  type WorkspaceRegistryEntry,
  type WorkspaceSlug,
} from '@ambrosio/schemas';

import type { CliContext } from '../context.js';

import {
  COMPOSE_CMD,
  composeArgs,
  dockerChildEnv,
  POSTGRES_SERVICE,
  runExec,
} from './infra-docker.js';
import { errnoCode } from './infra-shared.js';
import type { ComposeContext } from './infra-types.js';

/** Superuser the postgres container is created with; it connects over the local socket. */
export const BOOTSTRAP_ROLE = 'ambrosio_bootstrap' as const;
/** Role that owns every workspace database and runs the migrations. */
export const OWNER_ROLE = 'ambrosio_owner' as const;
/** Database every cluster has; used for statements that cannot run inside the workspace database. */
export const MAINTENANCE_DATABASE = 'postgres' as const;
/** Extensions the baseline migration needs and the non-superuser owner cannot create. */
export const WORKSPACE_EXTENSIONS = ['pgcrypto', 'pg_trgm', 'vector'] as const;

export const SCRAM_ITERATIONS = 4_096 as const;
export const SCRAM_SALT_BYTES = 16 as const;
const ROLE_PASSWORD_BYTES = 32;
const KEYCHAIN_PREFIX = 'com.ambrosio.ws' as const;
const DATABASE_PREFIX = 'ambrosio_ws_' as const;
const ENV_FILE = '.env' as const;
const REGISTRY_TEMP_SUFFIX = '.tmp' as const;
const SCRATCH_DIR = 'scratch' as const;

export type RandomBytesFn = (size: number) => Uint8Array;

/** Maps the dashes of a slug to underscores so it can sit inside a SQL identifier. */
export function sqlSlug(slug: WorkspaceSlug): string {
  return slug.replaceAll('-', '_');
}

/** Database that holds one workspace: `ambrosio_ws_<sql slug>`. */
export function workspaceDatabaseName(slug: WorkspaceSlug): string {
  return `${DATABASE_PREFIX}${sqlSlug(slug)}`;
}

/** Directory of one workspace under the Ambrosio home. */
export function workspaceRoot(home: string, slug: WorkspaceSlug): string {
  return path.join(home, WORKSPACES_DIR, slug);
}

/** Directory that receives the dumps taken before a workspace migration. */
export function workspaceBackupDir(home: string, slug: WorkspaceSlug): string {
  return path.join(workspaceRoot(home, slug), 'backups');
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Builds the PostgreSQL SCRAM-SHA-256 verifier of a password: the stored key and the server key
 * derived with PBKDF2-HMAC-SHA-256. The server accepts it as an already-hashed `PASSWORD`, so the
 * statement that carries it never holds the plaintext.
 */
export function scramSha256Verifier(
  password: string,
  salt: Uint8Array,
  iterations: number = SCRAM_ITERATIONS,
): string {
  const saltedPassword = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
  const encodedSalt = Buffer.from(salt).toString('base64');
  return `SCRAM-SHA-256$${iterations}:${encodedSalt}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** Generates one random role password: 32 random bytes as base64url text. */
export function generateRolePassword(random: RandomBytesFn = randomBytes): string {
  return Buffer.from(random(ROLE_PASSWORD_BYTES)).toString('base64url');
}

export type SqlStatementRequest = {
  readonly database: string;
  readonly sql: string;
};

/** Runs SQL as the bootstrap superuser in one database and returns psql's standard output. */
export type SqlTransport = (request: SqlStatementRequest) => Promise<Result<string, AppError>>;

const VERIFIER_IN_TEXT = /SCRAM-SHA-256\$\S+/g;

/** First error line of psql output with any verifier removed, so a failure never echoes secrets. */
function firstErrorLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0);
  const marked = lines.find((candidate) => /\b(ERROR|FATAL):/.test(candidate));
  const marker = marked === undefined ? -1 : marked.search(/\b(ERROR|FATAL):/);
  const line = marked !== undefined ? marked.slice(marker) : (lines[0] ?? 'no error text');
  const text = line.replace(VERIFIER_IN_TEXT, '[redacted]');
  return text.length > 300 ? `${text.slice(0, 300)}[truncated]` : text;
}

/**
 * Creates the transport used by `up` and `workspace init`: `docker compose exec -T postgres psql`.
 * The statements travel on standard input only. They are written to a private file that is
 * unlinked while it is open, and the open descriptor becomes the child's standard input, so no
 * path exists while psql reads and nothing reaches argv, the environment or a log line.
 */
export function createPsqlTransport(ctx: CliContext, compose: ComposeContext): SqlTransport {
  return async (request) => {
    const scratch = path.join(ctx.homeDir, SCRATCH_DIR);
    let dir: string | undefined;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await mkdir(scratch, { recursive: true, mode: HOME_DIR_MODE });
      dir = await mkdtemp(path.join(scratch, 'psql-'));
      const file = path.join(dir, 'input.sql');
      await writeFile(file, request.sql, { mode: HOME_FILE_MODE, flag: 'wx' });
      handle = await open(file, 'r');
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
      const result = await runExec(ctx, {
        command: COMPOSE_CMD,
        args: composeArgs(compose.composeFile, [
          'exec',
          '-T',
          POSTGRES_SERVICE,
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
          request.database,
        ]),
        cwd: compose.composeDir,
        env: dockerChildEnv(ctx),
        stdinFileDescriptor: handle.fd,
      });
      if (!result.ok) {
        return result;
      }
      if (result.value.exitCode !== 0) {
        return err(
          appError('external_failed', 'psql reported an error', {
            exitCode: result.value.exitCode,
            reason: firstErrorLine(result.value.stderr),
          }),
        );
      }
      return ok(result.value.stdout);
    } catch (cause) {
      return err(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to run psql in the postgres container',
        ),
      );
    } finally {
      await handle?.close().catch(() => undefined);
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  };
}

export type EnsureDatabaseInput = {
  readonly slug: WorkspaceSlug;
  readonly sql: SqlTransport;
};

export type EnsureDatabaseOutput = {
  readonly database: string;
  readonly created: boolean;
};

/**
 * Makes sure the workspace database exists and holds the extensions the baseline migration needs.
 * The database is owned by the migration role; the extensions are created here, as superuser,
 * because that role cannot create them.
 */
export async function ensureWorkspaceDatabase(
  input: EnsureDatabaseInput,
): Promise<Result<EnsureDatabaseOutput, AppError>> {
  const database = workspaceDatabaseName(input.slug);
  const existing = await input.sql({
    database: MAINTENANCE_DATABASE,
    sql: `SELECT 1 FROM pg_database WHERE datname = ${quoteLiteral(database)};\n`,
  });
  if (!existing.ok) {
    return existing;
  }
  const exists = existing.value.trim() === '1';
  if (!exists) {
    const created = await input.sql({
      database: MAINTENANCE_DATABASE,
      sql: `CREATE DATABASE ${quoteIdentifier(database)} OWNER ${quoteIdentifier(OWNER_ROLE)};\n`,
    });
    if (!created.ok) {
      return err(
        appError(created.error.code, `Could not create database ${database}`, {
          ...created.error.details,
          database,
          reason: created.error.message,
        }),
      );
    }
  }
  const extensions = await input.sql({
    database,
    sql: WORKSPACE_EXTENSIONS.map(
      (extension) => `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(extension)};\n`,
    ).join(''),
  });
  if (!extensions.ok) {
    return err(
      appError(extensions.error.code, `Could not create extensions in ${database}`, {
        ...extensions.error.details,
        database,
        reason: extensions.error.message,
      }),
    );
  }
  return ok({ database, created: !exists });
}

export type ProvisionWorkspaceRolesInput = {
  readonly slug: WorkspaceSlug;
  readonly sql: SqlTransport;
  readonly secrets: SecretStore;
  readonly randomBytes?: RandomBytesFn;
};

export type RoleProvisionState = 'kept' | 'created' | 'password_reset';

export type ProvisionedRole = {
  readonly role: string;
  readonly loginName: string;
  readonly state: RoleProvisionState;
};

export type ProvisionWorkspaceRolesOutput = {
  readonly database: string;
  readonly roles: readonly ProvisionedRole[];
};

function roleFailure(
  slug: WorkspaceSlug,
  loginName: string,
  step: string,
  cause: AppError,
): AppError {
  return appError(cause.code, `Could not ${step} database role ${loginName}`, {
    slug,
    role: loginName,
    reason: cause.message,
    hint: 'Run `ambrosio up` again; provisioning converges from any partial state',
  });
}

/**
 * Creates the login roles of one workspace and the keychain entries that hold their passwords.
 *
 * Each role follows one rule per state. A role that exists and has a keychain entry is left alone.
 * A role that exists without an entry gets a new password, stored first, then `ALTER ROLE`. A role
 * that does not exist gets a new password, stored first and overwriting any stale entry, then
 * `CREATE ROLE`. A failure keeps the stored entry and stops with the role named; the next run sees
 * the same state and applies the same rule, so nothing needs cleanup. Membership, the read-only
 * default and the connect rights are re-applied on every run so a partial earlier run converges.
 */
export async function provisionWorkspaceRoles(
  input: ProvisionWorkspaceRolesInput,
): Promise<Result<ProvisionWorkspaceRolesOutput, AppError>> {
  const plan = workspaceRolePlan(input.slug);
  if (!plan.ok) {
    return plan;
  }
  const database = workspaceDatabaseName(input.slug);
  const random = input.randomBytes ?? randomBytes;

  const names = plan.value.map((entry) => quoteLiteral(entry.loginName)).join(', ');
  const listed = await input.sql({
    database,
    sql: `SELECT rolname FROM pg_roles WHERE rolname IN (${names}) ORDER BY rolname;\n`,
  });
  if (!listed.ok) {
    return err(
      appError(listed.error.code, `Could not list the database roles of workspace ${input.slug}`, {
        ...listed.error.details,
        slug: input.slug,
        reason: listed.error.message,
      }),
    );
  }
  const present = new Set(
    listed.value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );

  const roles: ProvisionedRole[] = [];
  for (const entry of plan.value) {
    const exists = present.has(entry.loginName);
    const stored = await input.secrets.has(entry.credentialName);
    if (!stored.ok) {
      return err(
        roleFailure(input.slug, entry.loginName, 'read the keychain entry of', stored.error),
      );
    }
    if (exists && stored.value) {
      roles.push({ role: entry.role, loginName: entry.loginName, state: 'kept' });
      continue;
    }
    const password = generateRolePassword(random);
    const saved = await input.secrets.set(entry.credentialName, password);
    if (!saved.ok) {
      return err(roleFailure(input.slug, entry.loginName, 'store the password of', saved.error));
    }
    const verifier = scramSha256Verifier(password, random(SCRAM_SALT_BYTES));
    const statement = exists
      ? `ALTER ROLE ${quoteIdentifier(entry.loginName)} WITH LOGIN PASSWORD ${quoteLiteral(verifier)};\n`
      : `CREATE ROLE ${quoteIdentifier(entry.loginName)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT PASSWORD ${quoteLiteral(verifier)};\n`;
    const applied = await input.sql({ database, sql: statement });
    if (!applied.ok) {
      return err(
        roleFailure(
          input.slug,
          entry.loginName,
          exists ? 'reset the password of' : 'create',
          applied.error,
        ),
      );
    }
    roles.push({
      role: entry.role,
      loginName: entry.loginName,
      state: exists ? 'password_reset' : 'created',
    });
  }

  const readOnly = plan.value.find((entry) => entry.role === 'sql_ro');
  invariant(readOnly !== undefined, 'the role plan always holds the read-only role');
  const quotedDatabase = quoteIdentifier(database);
  const logins = plan.value.map((entry) => quoteIdentifier(entry.loginName)).join(', ');
  const statements: string[] = plan.value.map(
    (entry) =>
      `GRANT ${quoteIdentifier(entry.inherits)} TO ${quoteIdentifier(entry.loginName)} WITH INHERIT TRUE;\n`,
  );
  // The shared development logins hold connect rights on the first database from initdb; a member
  // of one workspace's roles would reach that database through them unless the right is removed.
  statements.push(
    `ALTER ROLE ${quoteIdentifier(readOnly.loginName)} SET default_transaction_read_only = on;\n`,
    `REVOKE CONNECT ON DATABASE ${quotedDatabase} FROM PUBLIC;\n`,
    `REVOKE CONNECT ON DATABASE ${quotedDatabase} FROM ${quoteIdentifier('ambrosio_app')}, ${quoteIdentifier('ambrosio_sql_ro')};\n`,
    `GRANT CONNECT ON DATABASE ${quotedDatabase} TO ${logins};\n`,
  );
  const finished = await input.sql({ database, sql: statements.join('') });
  if (!finished.ok) {
    return err(
      appError(
        finished.error.code,
        `Could not apply the connect rights of workspace ${input.slug}`,
        {
          ...finished.error.details,
          slug: input.slug,
          reason: finished.error.message,
          hint: 'Run `ambrosio up` again; provisioning converges from any partial state',
        },
      ),
    );
  }
  return ok({ database, roles });
}

export type EnsureComposeEnvInput = {
  readonly composeDir: string;
  readonly home: string;
  readonly databaseName: string;
  readonly databasePort: number;
  readonly randomBytes?: RandomBytesFn;
};

function passwordLine(name: string, random: RandomBytesFn): string {
  return `${name}=${Buffer.from(random(24)).toString('hex')}\n`;
}

/**
 * Creates the `.env` file that compose reads when it is absent, with mode 0600 and generated
 * passwords; an existing file is never touched. The bootstrap, owner, app and read-only passwords
 * live in this file, a process of the same user can read it, and the file is never printed.
 */
export async function ensureComposeEnvFile(
  input: EnsureComposeEnvInput,
): Promise<Result<{ readonly created: boolean }, AppError>> {
  const random = input.randomBytes ?? randomBytes;
  const target = path.join(input.composeDir, ENV_FILE);
  const content =
    [
      '# Created by `ambrosio up`. It holds local database passwords: keep it private.',
      `AMBROSIO_DB_PORT=${input.databasePort}`,
      `AMBROSIO_DB_NAME=${input.databaseName}`,
      `AMBROSIO_HOME=${input.home}`,
    ].join('\n') +
    '\n' +
    passwordLine('AMBROSIO_BOOTSTRAP_PASSWORD', random) +
    passwordLine('AMBROSIO_OWNER_PASSWORD', random) +
    passwordLine('AMBROSIO_APP_PASSWORD', random) +
    passwordLine('AMBROSIO_SQL_RO_PASSWORD', random);
  try {
    await writeFile(target, content, { mode: HOME_FILE_MODE, flag: 'wx' });
    return ok({ created: true });
  } catch (cause) {
    if (errnoCode(cause) === 'EEXIST') {
      return ok({ created: false });
    }
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to create the compose environment file',
        { path: target },
      ),
    );
  }
}

const EMPTY_REGISTRY: WorkspaceRegistry = { version: 1, defaultSlug: null, workspaces: [] };

export function workspaceRegistryPath(home: string): string {
  return path.join(home, SUPERVISOR_REGISTRY_RELATIVE_PATH);
}

/** Reads the supervisor registry; a missing file is an empty registry. */
export async function readWorkspaceRegistry(
  home: string,
): Promise<Result<WorkspaceRegistry, AppError>> {
  const target = workspaceRegistryPath(home);
  let text: string;
  try {
    text = await readFile(target, 'utf8');
  } catch (cause) {
    if (errnoCode(cause) === 'ENOENT') {
      return ok(EMPTY_REGISTRY);
    }
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to read the workspace registry',
        { path: target },
      ),
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(
      appError('validation_failed', 'The workspace registry file is not valid JSON', {
        path: target,
      }),
    );
  }
  const checked = validate(WorkspaceRegistrySchema, parsed);
  if (!checked.ok) {
    return err(
      appError('validation_failed', 'The workspace registry file does not match its schema', {
        path: target,
      }),
    );
  }
  return ok(checked.value);
}

/** Writes the registry atomically with mode 0600 beside the final file. */
export async function writeWorkspaceRegistry(
  home: string,
  registry: WorkspaceRegistry,
): Promise<Result<void, AppError>> {
  const checked = validate(WorkspaceRegistrySchema, registry);
  if (!checked.ok) {
    return err(appError('validation_failed', 'The workspace registry does not match its schema'));
  }
  const target = workspaceRegistryPath(home);
  const staging = `${target}${REGISTRY_TEMP_SUFFIX}`;
  try {
    await mkdir(path.dirname(target), { recursive: true, mode: HOME_DIR_MODE });
    await writeFile(staging, `${JSON.stringify(registry, null, 2)}\n`, {
      mode: HOME_FILE_MODE,
    });
    await rename(staging, target);
    return ok(undefined);
  } catch (cause) {
    await rm(staging, { force: true }).catch(() => undefined);
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to write the workspace registry',
        { path: target },
      ),
    );
  }
}

export type RegistryEntryInput = {
  readonly home: string;
  readonly slug: WorkspaceSlug;
  readonly displayName: string;
  readonly gitEmail?: string | undefined;
  readonly repoRealpaths?: readonly string[];
  readonly now: Date;
};

/** Builds the registry entry of a workspace whose database and root exist. */
export function buildRegistryEntry(input: RegistryEntryInput): WorkspaceRegistryEntry {
  return {
    slug: input.slug,
    displayName: input.displayName,
    root: workspaceRoot(input.home, input.slug),
    databaseName: workspaceDatabaseName(input.slug),
    keychainPrefix: `${KEYCHAIN_PREFIX}.${input.slug}`,
    ...(input.gitEmail === undefined ? {} : { gitIdentity: { email: input.gitEmail } }),
    repoRealpaths: [...(input.repoRealpaths ?? [])],
    state: 'hibernated',
    createdAt: toIso(input.now),
  };
}

/** Creates the workspace root and its subdirectories with owner-only permissions. */
export async function ensureWorkspaceRoot(
  home: string,
  slug: WorkspaceSlug,
): Promise<Result<string, AppError>> {
  const root = workspaceRoot(home, slug);
  try {
    await mkdir(root, { recursive: true, mode: HOME_DIR_MODE });
    for (const dir of WORKSPACE_DIRS) {
      await mkdir(path.join(root, dir), { recursive: true, mode: HOME_DIR_MODE });
    }
    return ok(root);
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to create the workspace directory',
        { path: root },
      ),
    );
  }
}
