// SPDX-License-Identifier: Apache-2.0
import type { PoolConfig } from 'pg';
import type { PostgresCursor, PostgresPoolClient, PostgresQueryResult } from 'kysely';
import { describe, expect, it, vi } from 'vitest';

import { appError, err, InvariantError, ok, type Result } from '@ambrosio/kernel';

import { SECRET_NAME_PATTERN, SecretValue, type SecretStore } from '../secrets/keychain.js';
import {
  capacityCheck,
  createRoleCredentialResolver,
  createRolePoolRegistry,
  DB_RUNTIME_ROLES,
  ROLE_POOL_MAX,
  roleCredentialSecretName,
  sumRolePoolMax,
  type DbRuntimeRole,
  type IngestTx,
  type PgPoolLike,
  type ReadConn,
  type ReviewTx,
  type RoleCredential,
  type RolePoolRegistry,
  type RolePoolRegistryConfig,
  type SqlRoConn,
} from './role-pools.js';

const SLUG = 'acme-core';

function passwordOf(role: DbRuntimeRole): string {
  return `pw-${role}-do-not-leak`;
}

function credentialOf(role: DbRuntimeRole): Result<RoleCredential> {
  return ok({ user: `ws_acme_core_${role}`, password: new SecretValue(passwordOf(role)) });
}

type SessionBehaviour = {
  readonly rolsuper?: boolean;
  readonly who?: string;
  readonly foreignData?: boolean;
};

type Waiter = {
  readonly resolve: (client: PostgresPoolClient) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

class FakeClient implements PostgresPoolClient {
  readonly #pool: FakePool;

  constructor(pool: FakePool) {
    this.#pool = pool;
  }

  query<R>(sql: string, parameters: ReadonlyArray<unknown>): Promise<PostgresQueryResult<R>>;
  query<R>(cursor: PostgresCursor<R>): PostgresCursor<R>;
  query<R>(first: string | PostgresCursor<R>): Promise<PostgresQueryResult<R>> | PostgresCursor<R> {
    if (typeof first !== 'string') {
      throw new Error('the fake client does not stream cursors');
    }
    return Promise.resolve(this.#pool.answer<R>(first));
  }

  release(): void {
    this.#pool.releaseClient();
  }
}

class FakePool implements PgPoolLike {
  readonly config: PoolConfig;
  readonly statements: string[] = [];
  ended = 0;
  active = 0;
  peak = 0;
  readonly #waiters: Waiter[] = [];
  readonly #behaviour: SessionBehaviour;

  constructor(config: PoolConfig, behaviour: SessionBehaviour) {
    this.config = config;
    this.#behaviour = behaviour;
  }

  connect(): Promise<PostgresPoolClient> {
    if (this.active < (this.config.max ?? 10)) {
      this.#take();
      return Promise.resolve(new FakeClient(this));
    }
    return new Promise<PostgresPoolClient>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) {
          this.#waiters.splice(index, 1);
        }
        reject(new Error('timeout exceeded when trying to connect'));
      }, this.config.connectionTimeoutMillis);
      this.#waiters.push({ resolve, timer });
    });
  }

  end(): Promise<void> {
    this.ended += 1;
    return Promise.resolve();
  }

  releaseClient(): void {
    this.active -= 1;
    const next = this.#waiters.shift();
    if (next !== undefined) {
      clearTimeout(next.timer);
      this.#take();
      next.resolve(new FakeClient(this));
    }
  }

  answer<R>(text: string): PostgresQueryResult<R> {
    this.statements.push(text.replace(/\s+/g, ' ').trim());
    let rows: unknown[] = [];
    if (text.includes('rolsuper')) {
      rows = [
        {
          rolsuper: this.#behaviour.rolsuper ?? false,
          who: this.#behaviour.who ?? this.config.user,
        },
      ];
    } else if (text.includes('postgres_fdw')) {
      rows = this.#behaviour.foreignData === true ? [{ '?column?': 1 }] : [];
    }
    return { command: 'SELECT', rowCount: rows.length, rows: rows as R[] };
  }

  #take(): void {
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
  }
}

type Harness = {
  readonly registry: RolePoolRegistry;
  readonly pools: FakePool[];
  poolOf(role: DbRuntimeRole): FakePool;
};

function createHarness(
  overrides: Partial<RolePoolRegistryConfig> = {},
  behaviour: SessionBehaviour = {},
): Harness {
  const pools: FakePool[] = [];
  const registry = createRolePoolRegistry(
    {
      workspaceSlug: SLUG,
      host: '127.0.0.1',
      port: 5432,
      database: 'ambrosio_ws_acme_core',
      credentialFor: (role) => Promise.resolve(credentialOf(role)),
      ...overrides,
    },
    {
      createPool: (config) => {
        const pool = new FakePool(config, behaviour);
        pools.push(pool);
        return pool;
      },
    },
  );
  return {
    registry,
    pools,
    poolOf(role) {
      const pool = pools.find((candidate) =>
        candidate.config.application_name?.endsWith(`:${role}`),
      );
      if (pool === undefined) {
        throw new Error(`no pool was opened for ${role}`);
      }
      return pool;
    },
  };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 100; turn += 1) {
    await Promise.resolve();
  }
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

async function useEveryRole(registry: RolePoolRegistry): Promise<void> {
  const body = (): Promise<Result<null>> => Promise.resolve(ok(null));
  await registry.withReviewTx(body);
  await registry.withIngestTx(body);
  await registry.withDreamTx(body);
  await registry.withMetaTx(body);
  await registry.withEvalTx(body);
  await registry.withPrivacyTx(body);
  await registry.withAppTx(body);
  await registry.withReadConn(body);
  await registry.withSqlRoConn(body);
}

describe('createRolePoolRegistry', () => {
  it('opens no pool until a helper first needs a role', async () => {
    const harness = createHarness();
    expect(harness.pools).toHaveLength(0);

    const result = await harness.registry.withReviewTx(() => Promise.resolve(ok('done')));

    expect(result).toEqual(ok('done'));
    expect(harness.pools).toHaveLength(1);
    const config = harness.poolOf('review').config;
    expect(config.user).toBe('ws_acme_core_review');
    expect(config.password).toBe(passwordOf('review'));
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(5432);
    expect(config.database).toBe('ambrosio_ws_acme_core');
    expect(config.statement_timeout).toBe(30_000);
    expect(config.connectionTimeoutMillis).toBe(5_000);
  });

  it('names every pool ambrosio:<slug>:<role> and sizes it from the role table', async () => {
    const harness = createHarness();

    await useEveryRole(harness.registry);

    expect(harness.pools).toHaveLength(DB_RUNTIME_ROLES.length);
    for (const role of DB_RUNTIME_ROLES) {
      const config = harness.poolOf(role).config;
      expect(config.application_name).toBe(`ambrosio:${SLUG}:${role}`);
      expect(config.max).toBe(ROLE_POOL_MAX[role]);
    }
  });

  it('passes explicit statement and pool wait timeouts to each pool', async () => {
    const harness = createHarness({ statementTimeoutMs: 1_500, poolWaitTimeoutMs: 250 });

    await harness.registry.withAppTx(() => Promise.resolve(ok(null)));

    expect(harness.poolOf('app').config.statement_timeout).toBe(1_500);
    expect(harness.poolOf('app').config.connectionTimeoutMillis).toBe(250);
  });

  it('rejects a timeout that is not a positive integer as a programmer error', () => {
    const base: RolePoolRegistryConfig = {
      workspaceSlug: SLUG,
      host: '127.0.0.1',
      port: 5432,
      database: 'ambrosio_ws_acme_core',
      credentialFor: (role) => Promise.resolve(credentialOf(role)),
    };
    expect(() => createRolePoolRegistry({ ...base, statementTimeoutMs: 0 })).toThrow(
      'statementTimeoutMs must be a positive integer',
    );
    expect(() => createRolePoolRegistry({ ...base, poolWaitTimeoutMs: 1.5 })).toThrow(
      'poolWaitTimeoutMs must be a positive integer',
    );
    expect(() => createRolePoolRegistry({ ...base, port: 0 })).toThrow('port must be');
  });

  it('serves read connections from the read pool and SQL read-only connections from the sql_ro pool', async () => {
    const harness = createHarness();

    await harness.registry.withReadConn(() => Promise.resolve(ok(null)));
    expect(harness.pools.map((pool) => pool.config.user)).toEqual(['ws_acme_core_read']);

    await harness.registry.withSqlRoConn(() => Promise.resolve(ok(null)));
    expect(harness.pools.map((pool) => pool.config.user)).toEqual([
      'ws_acme_core_read',
      'ws_acme_core_sql_ro',
    ]);
    expect(harness.poolOf('read').statements).not.toContain('begin');
  });

  it('checks the session before the first statement of a pool and only once', async () => {
    const harness = createHarness();
    const body = (): Promise<Result<null>> => Promise.resolve(ok(null));

    await Promise.all([harness.registry.withAppTx(body), harness.registry.withAppTx(body)]);
    await harness.registry.withAppTx(body);

    expect(harness.pools).toHaveLength(1);
    const statements = harness.poolOf('app').statements;
    expect(statements[0]).toContain('rolsuper');
    expect(statements[1]).toContain("extname = 'postgres_fdw'");
    expect(statements.filter((text) => text.includes('rolsuper'))).toHaveLength(1);
    expect(statements.filter((text) => text === 'begin')).toHaveLength(3);
  });

  it('refuses credentials whose login does not match the workspace role name', async () => {
    const harness = createHarness({
      credentialFor: () =>
        Promise.resolve(ok({ user: 'ambrosio_owner', password: new SecretValue('owner-secret') })),
    });
    const callback = vi.fn(() => Promise.resolve(ok(null)));

    const result = await harness.registry.withReviewTx(callback);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(callback).not.toHaveBeenCalled();
    expect(harness.pools).toHaveLength(0);
  });

  it('refuses a superuser session with forbidden and closes the pool', async () => {
    const harness = createHarness({}, { rolsuper: true });
    const callback = vi.fn(() => Promise.resolve(ok(null)));

    const result = await harness.registry.withReviewTx(callback);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(result.error.message).toBe('role pool refused: review');
    expect(JSON.stringify(result.error)).not.toContain(passwordOf('review'));
    expect(callback).not.toHaveBeenCalled();
    expect(harness.poolOf('review').ended).toBe(1);
  });

  it('refuses a session that is not the expected login', async () => {
    const harness = createHarness({}, { who: 'ambrosio_owner' });

    const result = await harness.registry.withIngestTx(() => Promise.resolve(ok(null)));

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'role pool refused: ingest' },
    });
    expect(harness.poolOf('ingest').ended).toBe(1);
  });

  it('refuses a database where postgres_fdw is installed', async () => {
    const harness = createHarness({}, { foreignData: true });

    const result = await harness.registry.withReadConn(() => Promise.resolve(ok(null)));

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'forbidden', message: 'role pool refused: read' },
    });
    expect(harness.poolOf('read').ended).toBe(1);
  });

  it('returns the credential resolver error unchanged and never opens a pool', async () => {
    const failure = appError('precondition_failed', 'keychain entry is missing');
    const harness = createHarness({ credentialFor: () => Promise.resolve(err(failure)) });

    const result = await harness.registry.withReviewTx(() => Promise.resolve(ok(null)));

    expect(result).toEqual(err(failure));
    expect(harness.pools).toHaveLength(0);
  });

  it('refuses an incomplete credential instead of connecting without a password', async () => {
    const harness = createHarness({
      credentialFor: () =>
        Promise.resolve(ok({ user: 'ws_acme_core_app', password: new SecretValue('') })),
    });

    const result = await harness.registry.withAppTx(() => Promise.resolve(ok(null)));

    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(harness.pools).toHaveLength(0);
  });

  it('retries opening a role after a failed attempt', async () => {
    let calls = 0;
    const failure = appError('precondition_failed', 'not provisioned yet');
    const harness = createHarness({
      credentialFor: (role) => {
        calls += 1;
        return Promise.resolve(calls === 1 ? err(failure) : credentialOf(role));
      },
    });
    const body = (): Promise<Result<string>> => Promise.resolve(ok('served'));

    expect(await harness.registry.withAppTx(body)).toEqual(err(failure));
    expect(await harness.registry.withAppTx(body)).toEqual(ok('served'));
    expect(calls).toBe(2);
  });

  it('commits when the callback returns a value', async () => {
    const harness = createHarness();

    const result = await harness.registry.withAppTx(() => Promise.resolve(ok(42)));

    expect(result).toEqual(ok(42));
    const statements = harness.poolOf('app').statements;
    expect(statements).toContain('begin');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
  });

  it('rolls back and returns the same error when the callback returns an error result', async () => {
    const harness = createHarness();
    const failure = appError('conflict', 'stale revision');

    const result = await harness.registry.withReviewTx(() => Promise.resolve(err(failure)));

    expect(result).toEqual(err(failure));
    if (!result.ok) {
      expect(result.error).toBe(failure);
    }
    const statements = harness.poolOf('review').statements;
    expect(statements).toContain('rollback');
    expect(statements).not.toContain('commit');
  });

  it('rolls back and maps a database error thrown inside the callback', async () => {
    const harness = createHarness();

    const result = await harness.registry.withIngestTx(() =>
      Promise.reject(pgError('42501', 'permission denied for table knowledge_unit')),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(harness.poolOf('ingest').statements).toContain('rollback');
  });

  it('keeps database passwords out of mapped error text', async () => {
    const harness = createHarness();
    const password = passwordOf('read');

    const result = await harness.registry.withReadConn(() =>
      Promise.reject(new Error(`connection to ws_acme_core_read failed with ${password}`)),
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('external_failed');
    expect(result.error.message).not.toContain(password);
    expect(result.error.message).toContain('[REDACTED]');
  });

  it('rethrows programmer errors instead of turning them into results', async () => {
    const harness = createHarness();

    await expect(
      harness.registry.withAppTx(() => Promise.reject(new InvariantError('broken invariant'))),
    ).rejects.toThrow('broken invariant');
    await expect(
      harness.registry.withReadConn(() => Promise.reject(new InvariantError('broken invariant'))),
    ).rejects.toThrow('broken invariant');
  });

  it('makes a fourth concurrent app helper wait until one of the three running finishes', async () => {
    const harness = createHarness();
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const running = gates.map((gate, index) =>
      harness.registry.withAppTx(async () => {
        started.push(index);
        await gate.promise;
        return ok(index);
      }),
    );
    await flush();
    expect(started).toEqual([0, 1, 2]);

    let fourthStarted = false;
    const fourth = harness.registry.withAppTx(() => {
      fourthStarted = true;
      return Promise.resolve(ok(3));
    });
    await flush();
    expect(fourthStarted).toBe(false);

    gates[0]?.resolve();
    expect(await fourth).toEqual(ok(3));
    expect(fourthStarted).toBe(true);

    gates[1]?.resolve();
    gates[2]?.resolve();
    expect(await Promise.all(running)).toEqual([ok(0), ok(1), ok(2)]);
    expect(harness.poolOf('app').peak).toBe(ROLE_POOL_MAX.app);
  });

  it('fails with timeout when a helper waits longer than the pool wait', async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({ poolWaitTimeoutMs: 1_000 });
      const gates = [deferred(), deferred(), deferred()];
      const running = gates.map((gate) =>
        harness.registry.withAppTx(async () => {
          await gate.promise;
          return ok(null);
        }),
      );
      await flush();

      const waiting = harness.registry.withAppTx(() => Promise.resolve(ok('never runs')));
      await flush();
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await waiting;

      expect(result).toMatchObject({ ok: false, error: { code: 'timeout' } });

      for (const gate of gates) {
        gate.resolve();
      }
      await Promise.all(running);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends every opened pool once on close and refuses later work', async () => {
    const harness = createHarness();
    const body = (): Promise<Result<null>> => Promise.resolve(ok(null));
    await harness.registry.withAppTx(body);
    await harness.registry.withReadConn(body);

    await harness.registry.close();
    await harness.registry.close();

    expect(harness.pools).toHaveLength(2);
    expect(harness.poolOf('app').ended).toBe(1);
    expect(harness.poolOf('read').ended).toBe(1);

    const afterClose = await harness.registry.withAppTx(body);
    expect(afterClose).toMatchObject({
      ok: false,
      error: { code: 'unavailable', message: 'role pool registry is closed' },
    });
    expect(harness.pools).toHaveLength(2);
  });

  it('waits for an open that is still in flight before closing', async () => {
    const gate = deferred();
    const harness = createHarness({
      credentialFor: async (role) => {
        await gate.promise;
        return credentialOf(role);
      },
    });

    const running = harness.registry.withAppTx(() => Promise.resolve(ok(null)));
    await flush();
    const closing = harness.registry.close();
    gate.resolve();
    await closing;
    await running;

    expect(harness.pools).toHaveLength(1);
    expect(harness.poolOf('app').ended).toBe(1);
  });
});

describe('databaseFor', () => {
  it('returns the verified handle of one role and reuses it for later calls', async () => {
    const harness = createHarness();

    const first = await harness.registry.databaseFor('eval');
    const second = await harness.registry.databaseFor('eval');

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toBe(first.value);
    }
    expect(harness.pools).toHaveLength(1);
    expect(harness.poolOf('eval').config.user).toBe('ws_acme_core_eval');
  });

  it('hands out the sql_ro handle from the same pool that serves SQL read-only connections', async () => {
    const harness = createHarness();

    const handle = await harness.registry.databaseFor('sql_ro');
    const served = await harness.registry.withSqlRoConn((conn) => Promise.resolve(ok(conn)));

    expect(handle.ok).toBe(true);
    expect(served.ok).toBe(true);
    if (handle.ok && served.ok) {
      expect(served.value).toBe(handle.value);
    }
    expect(harness.pools).toHaveLength(1);
    expect(harness.poolOf('sql_ro').config.user).toBe('ws_acme_core_sql_ro');
  });

  it('refuses to hand out a role whose session check fails', async () => {
    const harness = createHarness({}, { rolsuper: true });

    const result = await harness.registry.databaseFor('app');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('destroys the handle when the registry closes and refuses later requests', async () => {
    const harness = createHarness();
    await harness.registry.databaseFor('app');

    await harness.registry.close();
    const afterClose = await harness.registry.databaseFor('app');

    expect(harness.poolOf('app').ended).toBe(1);
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) {
      expect(afterClose.error.code).toBe('unavailable');
    }
  });
});

describe('capacityCheck', () => {
  it('sums the role pool sizes to seventeen connections', () => {
    expect(sumRolePoolMax()).toBe(17);
  });

  it('has a pool size for every runtime role and none for the owner', () => {
    expect(Object.keys(ROLE_POOL_MAX).sort()).toEqual([...DB_RUNTIME_ROLES].sort());
    expect(Object.keys(ROLE_POOL_MAX)).not.toContain('owner');
  });

  it('accepts three workspaces on a server that allows one hundred connections', () => {
    expect(capacityCheck(100, 3)).toEqual(ok(undefined));
  });

  it('refuses three workspaces on a server that allows forty connections and names both numbers', () => {
    const result = capacityCheck(40, 3);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
    expect(result.error.message).toContain('54');
    expect(result.error.message).toContain('40');
    expect(result.error.details).toEqual({
      needed: 54,
      maxConnections: 40,
      activeWorkspaces: 3,
      perWorkspace: 18,
    });
  });

  it('allows exactly eighty percent of max_connections and refuses one connection more', () => {
    expect(capacityCheck(90, 4)).toEqual(ok(undefined));
    expect(capacityCheck(89, 4)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('accepts an installation without active workspaces', () => {
    expect(capacityCheck(10, 0)).toEqual(ok(undefined));
  });

  it('rejects limits that are not whole numbers in range', () => {
    expect(capacityCheck(0, 1)).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(capacityCheck(100, -1)).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(capacityCheck(100, 1.5)).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
  });
});

describe('role credential resolver', () => {
  function storeWith(entries: Record<string, string | null>): {
    store: Pick<SecretStore, 'get'>;
    asked: string[];
  } {
    const asked: string[] = [];
    return {
      asked,
      store: {
        get: (name) => {
          asked.push(name);
          const value = entries[name];
          return Promise.resolve(
            ok(value === undefined || value === null ? null : new SecretValue(value)),
          );
        },
      },
    };
  }

  it('names the secret after the role without underscores', () => {
    expect(roleCredentialSecretName('review')).toBe('db.role.review');
    expect(roleCredentialSecretName('sql_ro')).toBe('db.role.sqlro');
    for (const role of DB_RUNTIME_ROLES) {
      expect(roleCredentialSecretName(role)).toMatch(SECRET_NAME_PATTERN);
    }
  });

  it('pairs the workspace login role with the stored password', async () => {
    const { store, asked } = storeWith({ 'db.role.sqlro': 'sql-ro-password' });
    const resolve = createRoleCredentialResolver({ workspaceSlug: SLUG, secrets: store });

    const result = await resolve('sql_ro');

    expect(asked).toEqual(['db.role.sqlro']);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.user).toBe('ws_acme_core_sql_ro');
    expect(result.value.password.reveal()).toBe('sql-ro-password');
  });

  it('fails closed when the secret was never provisioned', async () => {
    const { store } = storeWith({});
    const resolve = createRoleCredentialResolver({ workspaceSlug: SLUG, secrets: store });

    const result = await resolve('review');

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'precondition_failed',
        message: 'database role credential is not provisioned: review',
      },
    });
  });

  it('returns a keychain failure unchanged', async () => {
    const failure = appError('unavailable', 'keychain is locked');
    const resolve = createRoleCredentialResolver({
      workspaceSlug: SLUG,
      secrets: { get: () => Promise.resolve(err(failure)) },
    });

    expect(await resolve('app')).toEqual(err(failure));
  });
});

function takesReview(tx: ReviewTx): void {
  void tx;
}

function takesSqlRo(conn: SqlRoConn): void {
  void conn;
}

function compileTimeChecks(ingestTx: IngestTx, reviewTx: ReviewTx, readConn: ReadConn): void {
  takesReview(reviewTx);
  // @ts-expect-error an ingest transaction must not be accepted where a review transaction is required
  takesReview(ingestTx);
  // @ts-expect-error the read connection must not be accepted where the SQL read-only connection is required
  takesSqlRo(readConn);
}

describe('role-typed handles', () => {
  it('keeps role handles apart at compile time', () => {
    expect(typeof compileTimeChecks).toBe('function');
  });
});
