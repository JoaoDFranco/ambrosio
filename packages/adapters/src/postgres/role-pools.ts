// SPDX-License-Identifier: Apache-2.0
/**
 * Per-role connection pools for one workspace database.
 *
 * Every runtime role gets its own login and its own bounded pool, so a background job can never
 * starve the HTTP layer or the review path, and a transaction opened for one role can only be
 * handed to code that asks for that role. Pools open lazily and refuse to serve until the
 * connected session proves it is the expected non-superuser login.
 */

import { Pool, type PoolConfig } from 'pg';
import { Kysely, PostgresDialect, sql, type PostgresPool, type Transaction } from 'kysely';

import { DB_GROUP_ROLES, workspaceLoginRole, type DbGroupRole } from '@ambrosio/domain-platform';
import {
  appError,
  err,
  InvariantError,
  invariant,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { SecretStore, SecretValue } from '../secrets/keychain.js';
import type { Database } from './db-types.js';
import {
  DEFAULT_POOL_WAIT_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  mapPgError,
  scrubDatabaseErrorMessage,
} from './db.js';

/** Roles that runtime code may connect as; the owner role is never one of them. */
export const DB_RUNTIME_ROLES = DB_GROUP_ROLES;
export type DbRuntimeRole = DbGroupRole;

declare const roleBrand: unique symbol;

type RoleConn<R extends DbRuntimeRole> = Kysely<Database> & { readonly [roleBrand]: R };

/** Roles whose pool may be handed out as a long-lived database handle: every runtime role. */
export type HandleRole = DbRuntimeRole;

/**
 * Database handle of exactly one role's pool; the brand stops cross-role hand-offs. The `sql_ro`
 * handle is a `SqlRoConn`, which only the read-only SQL executor accepts.
 */
export type RoleDatabase<R extends HandleRole> = RoleConn<R>;

/** A transaction opened by the pool of exactly one role; the brand stops cross-role hand-offs. */
export type RoleTx<R extends DbRuntimeRole> = Transaction<Database> & {
  readonly [roleBrand]: R;
};
export type ReviewTx = RoleTx<'review'>;
export type IngestTx = RoleTx<'ingest'>;
export type DreamTx = RoleTx<'dream'>;
export type MetaTx = RoleTx<'meta'>;
export type EvalTx = RoleTx<'eval'>;
export type PrivacyTx = RoleTx<'privacy'>;
export type AppTx = RoleTx<'app'>;

/** Connection of the `read` pool; only code that takes this type may read through that pool. */
export type ReadConn = RoleConn<'read'>;

/** Connection of the `sql_ro` pool; the read-only SQL executor accepts nothing else. */
export type SqlRoConn = RoleConn<'sql_ro'>;

export type RoleCredential = {
  readonly user: string;
  readonly password: SecretValue;
};

export type RolePoolRegistryConfig = {
  readonly workspaceSlug: WorkspaceSlug;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  /** Resolves the login for one role; a failure is returned to the caller unchanged. */
  readonly credentialFor: (role: DbRuntimeRole) => Promise<Result<RoleCredential>>;
  readonly statementTimeoutMs?: number;
  readonly poolWaitTimeoutMs?: number;
};

/** Pool surface the registry needs; `pg.Pool` satisfies it. */
export type PgPoolLike = PostgresPool;

export type RolePoolRegistryOptions = {
  /** Replaces the `pg` pool constructor so tests run without a database. */
  readonly createPool?: (config: PoolConfig) => PgPoolLike;
};

export type RolePoolRegistry = {
  withReviewTx<T>(fn: (tx: ReviewTx) => Promise<Result<T>>): Promise<Result<T>>;
  withIngestTx<T>(fn: (tx: IngestTx) => Promise<Result<T>>): Promise<Result<T>>;
  withDreamTx<T>(fn: (tx: DreamTx) => Promise<Result<T>>): Promise<Result<T>>;
  withMetaTx<T>(fn: (tx: MetaTx) => Promise<Result<T>>): Promise<Result<T>>;
  withEvalTx<T>(fn: (tx: EvalTx) => Promise<Result<T>>): Promise<Result<T>>;
  withPrivacyTx<T>(fn: (tx: PrivacyTx) => Promise<Result<T>>): Promise<Result<T>>;
  withAppTx<T>(fn: (tx: AppTx) => Promise<Result<T>>): Promise<Result<T>>;
  /** Always the `read` pool. */
  withReadConn<T>(fn: (conn: ReadConn) => Promise<Result<T>>): Promise<Result<T>>;
  /** Always the `sql_ro` pool. */
  withSqlRoConn<T>(fn: (conn: SqlRoConn) => Promise<Result<T>>): Promise<Result<T>>;
  /**
   * Opens the pool of one role and returns its verified handle, for adapters that keep a pool for
   * their whole lifetime. The handle is destroyed by `close()`; callers never destroy it.
   */
  databaseFor<R extends HandleRole>(role: R): Promise<Result<RoleDatabase<R>>>;
  /** Waits for in-flight opens, then ends every pool; later calls fail with `unavailable`. */
  close(): Promise<void>;
};

/**
 * Largest number of connections each role's pool may hold. The sizes follow the peak concurrency
 * of each role: `read` serves two concurrent runs, the MCP tools, library reads and the proposal
 * validator; `review` serves an accept, the source-event handler and the gate or publish job at
 * once; `app` serves the HTTP layer's own tables; `eval` serves a probe reader and a spend ledger
 * write; every other role runs one job at a time.
 */
export const ROLE_POOL_MAX: Readonly<Record<DbRuntimeRole, number>> = {
  app: 3,
  read: 4,
  review: 3,
  ingest: 1,
  dream: 1,
  meta: 1,
  eval: 2,
  privacy: 1,
  sql_ro: 1,
};

/** Share of the server's `max_connections` that Ambrosio workspaces may claim, in percent. */
const CAPACITY_SHARE_PERCENT = 80;

/** Connections the maintenance login of one workspace holds next to its role pools. */
const MAINTENANCE_CONNECTIONS = 1;

const CLOSED_MESSAGE = 'role pool registry is closed';

/** Sum of every role's pool size: the connections one workspace's runtime can hold at once. */
export function sumRolePoolMax(): number {
  let total = 0;
  for (const role of DB_RUNTIME_ROLES) {
    total += ROLE_POOL_MAX[role];
  }
  return total;
}

/**
 * Checks that the active workspaces fit within 80% of the server's `max_connections`. Each
 * workspace needs every role pool at full size plus one maintenance connection. A failed check
 * fails closed with `unavailable`.
 */
export function capacityCheck(maxConnections: number, activeWorkspaces: number): Result<void> {
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    return err(appError('validation_failed', 'maxConnections must be a positive integer'));
  }
  if (!Number.isInteger(activeWorkspaces) || activeWorkspaces < 0) {
    return err(appError('validation_failed', 'activeWorkspaces must be a non-negative integer'));
  }
  const perWorkspace = sumRolePoolMax() + MAINTENANCE_CONNECTIONS;
  const needed = activeWorkspaces * perWorkspace;
  if (needed * 100 > maxConnections * CAPACITY_SHARE_PERCENT) {
    return err(
      appError(
        'unavailable',
        `database connection capacity exceeded: ${needed} connections needed for ${activeWorkspaces} workspaces, but at most ${CAPACITY_SHARE_PERCENT}% of ${maxConnections} may be used`,
        { needed, maxConnections, activeWorkspaces, perWorkspace },
      ),
    );
  }
  return ok(undefined);
}

/** Keychain secret that holds the password of one role: `db.role.<role without underscores>`. */
export function roleCredentialSecretName(role: DbRuntimeRole): string {
  return `db.role.${role.replaceAll('_', '')}`;
}

/**
 * Builds the `credentialFor` callback from a workspace secret store: the login name derives from
 * the workspace slug and the password comes from the keychain. A missing secret fails closed;
 * there is never a fallback to another role's login.
 */
export function createRoleCredentialResolver(options: {
  readonly workspaceSlug: WorkspaceSlug;
  readonly secrets: Pick<SecretStore, 'get'>;
}): (role: DbRuntimeRole) => Promise<Result<RoleCredential>> {
  return async (role) => {
    const secret = await options.secrets.get(roleCredentialSecretName(role));
    if (!secret.ok) {
      return secret;
    }
    if (secret.value === null) {
      return err(
        appError('precondition_failed', `database role credential is not provisioned: ${role}`, {
          role,
        }),
      );
    }
    return ok({
      user: workspaceLoginRole(options.workspaceSlug, role),
      password: secret.value,
    });
  };
}

type OpenPool = {
  readonly db: Kysely<Database>;
  readonly password: string;
};

class RollbackSignal extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super('transaction rolled back after an error result');
    this.name = 'RollbackSignal';
    this.failure = failure;
  }
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  invariant(Number.isInteger(resolved) && resolved > 0, `${label} must be a positive integer`);
  return resolved;
}

function refused(role: DbRuntimeRole, reason: string): AppError {
  return appError('forbidden', `role pool refused: ${role}`, { role, reason });
}

function scrubAppError(error: AppError, password: string): AppError {
  let message = scrubDatabaseErrorMessage(error.message, '');
  if (password.length > 0) {
    message = message.split(password).join('[REDACTED]');
  }
  return appError(error.code, message, error.details, error.cause);
}

function defaultCreatePool(config: PoolConfig): PgPoolLike {
  const pool = new Pool(config);
  // An idle client error would otherwise crash the process; pg evicts the broken client and the
  // next query surfaces a mapped error.
  pool.on('error', () => undefined);
  return pool;
}

async function verifySession(
  db: Kysely<Database>,
  role: DbRuntimeRole,
  expectedUser: string,
): Promise<Result<void>> {
  const session = await sql<{ rolsuper: boolean; who: string }>`
    SELECT r.rolsuper, current_user AS who FROM pg_roles r WHERE r.rolname = current_user
  `.execute(db);
  const row = session.rows[0];
  if (row === undefined || row.rolsuper !== false) {
    return err(refused(role, 'superuser or unknown session role'));
  }
  if (row.who !== expectedUser) {
    return err(refused(role, 'unexpected session role'));
  }
  const foreignData = await sql`
    SELECT 1 FROM pg_extension WHERE extname = 'postgres_fdw'
  `.execute(db);
  if (foreignData.rows.length > 0) {
    return err(refused(role, 'postgres_fdw is installed'));
  }
  return ok(undefined);
}

/**
 * Creates the registry for one workspace. Nothing connects until a helper first needs a role, and
 * a role whose credential, login or session check fails never serves a query.
 */
export function createRolePoolRegistry(
  config: RolePoolRegistryConfig,
  options: RolePoolRegistryOptions = {},
): RolePoolRegistry {
  invariant(config.host.length > 0, 'host must not be empty');
  invariant(config.database.length > 0, 'database must not be empty');
  invariant(
    Number.isInteger(config.port) && config.port > 0 && config.port < 65_536,
    'port must be an integer between 1 and 65535',
  );
  const statementTimeoutMs = positiveInteger(
    config.statementTimeoutMs,
    DEFAULT_STATEMENT_TIMEOUT_MS,
    'statementTimeoutMs',
  );
  const poolWaitTimeoutMs = positiveInteger(
    config.poolWaitTimeoutMs,
    DEFAULT_POOL_WAIT_TIMEOUT_MS,
    'poolWaitTimeoutMs',
  );
  const createPool = options.createPool ?? defaultCreatePool;

  const opened = new Map<DbRuntimeRole, OpenPool>();
  const opening = new Map<DbRuntimeRole, Promise<Result<OpenPool>>>();
  let closed = false;

  async function openPool(role: DbRuntimeRole): Promise<Result<OpenPool>> {
    const credential = await config.credentialFor(role);
    if (!credential.ok) {
      return credential;
    }
    const password = credential.value.password.reveal();
    if (credential.value.user.length === 0 || password.length === 0) {
      return err(
        appError('validation_failed', `database role credential is incomplete: ${role}`, { role }),
      );
    }
    const expectedUser = workspaceLoginRole(config.workspaceSlug, role);
    if (credential.value.user !== expectedUser) {
      return err(refused(role, 'unexpected login for role'));
    }
    const poolConfig: PoolConfig = {
      host: config.host,
      port: config.port,
      database: config.database,
      user: credential.value.user,
      password,
      max: ROLE_POOL_MAX[role],
      application_name: `ambrosio:${config.workspaceSlug}:${role}`,
      statement_timeout: statementTimeoutMs,
      connectionTimeoutMillis: poolWaitTimeoutMs,
    };
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: () => Promise.resolve(createPool(poolConfig)) }),
    });
    try {
      const verified = await verifySession(db, role, expectedUser);
      if (!verified.ok) {
        await db.destroy();
        return verified;
      }
    } catch (error) {
      await db.destroy().catch(() => undefined);
      if (error instanceof InvariantError) {
        throw error;
      }
      return err(scrubAppError(mapPgError(error), password));
    }
    const entry: OpenPool = { db, password };
    opened.set(role, entry);
    return ok(entry);
  }

  function poolFor(role: DbRuntimeRole): Promise<Result<OpenPool>> {
    if (closed) {
      return Promise.resolve(err(appError('unavailable', CLOSED_MESSAGE)));
    }
    const existing = opened.get(role);
    if (existing !== undefined) {
      return Promise.resolve(ok(existing));
    }
    let pending = opening.get(role);
    if (pending === undefined) {
      pending = openPool(role).finally(() => {
        opening.delete(role);
      });
      opening.set(role, pending);
    }
    return pending;
  }

  function failureOf(error: unknown, password: string): AppError {
    if (error instanceof InvariantError) {
      throw error;
    }
    return scrubAppError(mapPgError(error), password);
  }

  async function withTx<R extends DbRuntimeRole, T>(
    role: R,
    fn: (tx: RoleTx<R>) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const pool = await poolFor(role);
    if (!pool.ok) {
      return pool;
    }
    try {
      return await pool.value.db.transaction().execute(async (trx) => {
        const result = await fn(trx as RoleTx<R>);
        if (!result.ok) {
          throw new RollbackSignal(result.error);
        }
        return result;
      });
    } catch (error) {
      if (error instanceof RollbackSignal) {
        return err(error.failure);
      }
      return err(failureOf(error, pool.value.password));
    }
  }

  async function withConn<R extends DbRuntimeRole, T>(
    role: R,
    fn: (conn: RoleConn<R>) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const pool = await poolFor(role);
    if (!pool.ok) {
      return pool;
    }
    try {
      return await fn(pool.value.db as RoleConn<R>);
    } catch (error) {
      return err(failureOf(error, pool.value.password));
    }
  }

  let closing: Promise<void> | undefined;

  async function closeAll(): Promise<void> {
    closed = true;
    await Promise.allSettled([...opening.values()]);
    const entries = [...opened.values()];
    opened.clear();
    await Promise.allSettled(entries.map((entry) => entry.db.destroy()));
  }

  return {
    withReviewTx: (fn) => withTx('review', fn),
    withIngestTx: (fn) => withTx('ingest', fn),
    withDreamTx: (fn) => withTx('dream', fn),
    withMetaTx: (fn) => withTx('meta', fn),
    withEvalTx: (fn) => withTx('eval', fn),
    withPrivacyTx: (fn) => withTx('privacy', fn),
    withAppTx: (fn) => withTx('app', fn),
    withReadConn: (fn) => withConn('read', fn),
    withSqlRoConn: (fn) => withConn('sql_ro', fn),
    async databaseFor<R extends HandleRole>(role: R): Promise<Result<RoleDatabase<R>>> {
      const pool = await poolFor(role);
      if (!pool.ok) {
        return pool;
      }
      return ok(pool.value.db as RoleDatabase<R>);
    },
    close(): Promise<void> {
      closing ??= closeAll();
      return closing;
    },
  };
}
