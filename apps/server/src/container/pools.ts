// SPDX-License-Identifier: Apache-2.0
import {
  PgEvalUnitOfWork,
  PgUnitOfWork,
  createRoleCredentialResolver,
  createRolePoolRegistry,
  type HandleRole,
  type RoleDatabase,
  type RolePoolRegistry,
  type RolePoolRegistryOptions,
} from '@ambrosio/adapters/postgres';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import type { Tx, UnitOfWork } from '@ambrosio/app-kit';
import type { PoolUnitOfWork } from '@ambrosio/app-knowledge';
import { workspaceDatabaseName } from '@ambrosio/domain-platform';
import { err, type AppError, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';

/** Replaces the `pg` pool constructor so tests run without a database. */
export type PoolFactory = NonNullable<RolePoolRegistryOptions['createPool']>;

export const HANDLE_ROLES = [
  'app',
  'read',
  'review',
  'ingest',
  'dream',
  'meta',
  'eval',
  'privacy',
  'sql_ro',
] as const satisfies readonly HandleRole[];

type PoolRole = 'ingest' | 'review' | 'privacy';

/** Roles that run transactions through a `UnitOfWork`; `eval` has its own and `sql_ro` has none. */
type UnitOfWorkRole = Exclude<HandleRole, 'eval' | 'sql_ro'>;

class RolledBack extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super('transaction rolled back after an error result');
    this.name = 'RolledBack';
    this.failure = failure;
  }
}

/**
 * One short transaction on a named role's pool. A failed result rolls the transaction back and is
 * returned unchanged; a thrown error rolls back and propagates.
 */
export class RolePoolUnitOfWork<P extends PoolRole> implements PoolUnitOfWork<P> {
  readonly pool: P;
  readonly #inner: UnitOfWork;

  constructor(pool: P, inner: UnitOfWork) {
    this.pool = pool;
    this.#inner = inner;
  }

  async run<T>(fn: (tx: Tx) => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await this.#inner.run(async (tx) => {
        const result = await fn(tx);
        if (!result.ok) {
          throw new RolledBack(result.error);
        }
        return result;
      });
    } catch (error) {
      if (error instanceof RolledBack) {
        return err(error.failure);
      }
      throw error;
    }
  }
}

/** Every pool of one workspace, opened, verified and wrapped in its role's unit of work. */
export type WorkspacePools = {
  readonly slug: WorkspaceSlug;
  readonly registry: RolePoolRegistry;
  readonly databases: { readonly [R in HandleRole]: RoleDatabase<R> };
  /** Unit of work per role; `read` runs read-only transactions. */
  readonly uows: Readonly<Record<UnitOfWorkRole, UnitOfWork>>;
  /** The `sql_ro` pool seen as read-only connections only; nothing else reaches that login. */
  readonly sqlRo: Pick<RolePoolRegistry, 'withSqlRoConn'>;
  readonly evalUow: PgEvalUnitOfWork;
  readonly ingestUow: PoolUnitOfWork<'ingest'>;
  readonly reviewUow: PoolUnitOfWork<'review'>;
  readonly privacyUow: PoolUnitOfWork<'privacy'>;
  close(): Promise<void>;
};

export type OpenPoolsInput = {
  readonly slug: WorkspaceSlug;
  readonly config: LoadedConfig;
  readonly secrets: Pick<SecretStore, 'get'>;
  readonly createPool?: PoolFactory;
  readonly statementTimeoutMs?: number;
  readonly poolWaitTimeoutMs?: number;
};

/**
 * Opens the nine role pools of one workspace database, the `sql_ro` login included. A role whose
 * credential, login or session check fails stops the whole open: a workspace never runs with some
 * roles missing.
 */
export async function openWorkspacePools(input: OpenPoolsInput): Promise<Result<WorkspacePools>> {
  const database = input.config.config.database;
  const registry = createRolePoolRegistry(
    {
      workspaceSlug: input.slug,
      host: database.host,
      port: database.port,
      database: workspaceDatabaseName(input.slug),
      credentialFor: createRoleCredentialResolver({
        workspaceSlug: input.slug,
        secrets: input.secrets,
      }),
      ...(input.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: input.statementTimeoutMs }),
      ...(input.poolWaitTimeoutMs === undefined
        ? {}
        : { poolWaitTimeoutMs: input.poolWaitTimeoutMs }),
    },
    input.createPool === undefined ? {} : { createPool: input.createPool },
  );

  const opened: Partial<{ [R in HandleRole]: RoleDatabase<R> }> = {};
  for (const role of HANDLE_ROLES) {
    const handle = await registry.databaseFor(role);
    if (!handle.ok) {
      await registry.close();
      return handle;
    }
    Object.assign(opened, { [role]: handle.value });
  }
  const databases = opened as { readonly [R in HandleRole]: RoleDatabase<R> };

  const uows = {
    app: new PgUnitOfWork(databases.app),
    read: new PgUnitOfWork(databases.read),
    review: new PgUnitOfWork(databases.review),
    ingest: new PgUnitOfWork(databases.ingest),
    dream: new PgUnitOfWork(databases.dream),
    meta: new PgUnitOfWork(databases.meta),
    privacy: new PgUnitOfWork(databases.privacy),
  } satisfies Record<UnitOfWorkRole, UnitOfWork>;

  return {
    ok: true,
    value: {
      slug: input.slug,
      registry,
      databases,
      uows,
      sqlRo: { withSqlRoConn: (fn) => registry.withSqlRoConn(fn) },
      evalUow: new PgEvalUnitOfWork(databases.eval),
      ingestUow: new RolePoolUnitOfWork('ingest', uows.ingest),
      reviewUow: new RolePoolUnitOfWork('review', uows.review),
      privacyUow: new RolePoolUnitOfWork('privacy', uows.privacy),
      close: () => registry.close(),
    },
  };
}

/**
 * Runs one check on the `app` pool of a workspace and closes the registry again. Startup checks use
 * it so a workspace that fails them never keeps connections open.
 */
export async function withAppDatabase<T>(
  input: OpenPoolsInput,
  check: (database: RoleDatabase<'app'>) => Promise<Result<T>>,
): Promise<Result<T>> {
  const database = input.config.config.database;
  const registry = createRolePoolRegistry(
    {
      workspaceSlug: input.slug,
      host: database.host,
      port: database.port,
      database: workspaceDatabaseName(input.slug),
      credentialFor: createRoleCredentialResolver({
        workspaceSlug: input.slug,
        secrets: input.secrets,
      }),
    },
    input.createPool === undefined ? {} : { createPool: input.createPool },
  );
  try {
    const handle = await registry.databaseFor('app');
    if (!handle.ok) {
      return handle;
    }
    return await check(handle.value);
  } finally {
    await registry.close();
  }
}
