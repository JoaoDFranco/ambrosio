// SPDX-License-Identifier: Apache-2.0
import { Pool } from 'pg';
import {
  Kysely,
  PostgresDialect,
  sql,
  type PostgresCursor,
  type PostgresPool,
  type PostgresPoolClient,
  type PostgresQueryResult,
} from 'kysely';
import { describe, expect, it, vi } from 'vitest';

import type { SqlTargetRegistry } from '@ambrosio/app-platform';
import type { SqlTarget } from '@ambrosio/domain-platform';
import type { Result } from '@ambrosio/kernel';

import type { RolePoolRegistry, SqlRoConn } from '../postgres/role-pools.js';

import { PgReadOnlySqlExecutor, SQL_STATEMENT_TIMEOUT_MS } from './readonly-executor.js';

const TARGET: SqlTarget = {
  key: 'workspace',
  kind: 'ambrosio',
  allowedTables: ['public.notes'],
  approved: true,
  holdsCustomerData: false,
};

const LOGIN = 'ws_acme_core_sqlro';

const registry: SqlTargetRegistry = {
  list: () => [TARGET],
  resolve: (key) => (key === TARGET.key ? TARGET : null),
};

type Script = {
  readonly readOnly?: string;
  readonly user?: string;
  readonly rows?: readonly Record<string, unknown>[];
  readonly failOn?: { readonly pattern: RegExp; readonly code: string };
};

class FakeClient implements PostgresPoolClient {
  readonly statements: { sql: string; parameters: readonly unknown[] }[];
  readonly #script: Script;

  constructor(statements: { sql: string; parameters: readonly unknown[] }[], script: Script) {
    this.statements = statements;
    this.#script = script;
  }

  query<R>(text: string, parameters: ReadonlyArray<unknown>): Promise<PostgresQueryResult<R>>;
  query<R>(cursor: PostgresCursor<R>): PostgresCursor<R>;
  query<R>(
    first: string | PostgresCursor<R>,
    parameters: ReadonlyArray<unknown> = [],
  ): Promise<PostgresQueryResult<R>> | PostgresCursor<R> {
    if (typeof first !== 'string') {
      throw new Error('the fake client does not stream cursors');
    }
    const text = first;
    this.statements.push({ sql: text, parameters });
    const failure = this.#script.failOn;
    if (failure !== undefined && failure.pattern.test(text)) {
      return Promise.reject(Object.assign(new Error('failure'), { code: failure.code }));
    }
    let rows: unknown[] = [];
    if (/^SHOW transaction_read_only/i.test(text)) {
      rows = [{ transaction_read_only: this.#script.readOnly ?? 'on' }];
    } else if (/^SELECT current_user/i.test(text)) {
      rows = [{ current_user: this.#script.user ?? LOGIN }];
    } else if (/^SELECT \* FROM/i.test(text)) {
      const limit = Number(parameters[0]);
      rows = [...(this.#script.rows ?? [])].slice(0, limit);
    }
    return Promise.resolve({ command: 'SELECT', rowCount: rows.length, rows: rows as R[] });
  }

  release(): void {
    return undefined;
  }
}

function harness(script: Script = {}): {
  readonly statements: { sql: string; parameters: readonly unknown[] }[];
  readonly poolsFor: ReturnType<typeof vi.fn>;
  readonly executor: PgReadOnlySqlExecutor;
} {
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const pool: PostgresPool = {
    connect: () => Promise.resolve(new FakeClient(statements, script)),
    end: () => Promise.resolve(),
  };
  const db = new Kysely<Record<string, never>>({
    dialect: new PostgresDialect({ pool: () => Promise.resolve(pool) }),
  });
  const pools: Pick<RolePoolRegistry, 'withSqlRoConn'> = {
    withSqlRoConn: <T>(fn: (conn: SqlRoConn) => Promise<Result<T>>) =>
      fn(db as unknown as SqlRoConn),
  };
  const poolsFor = vi.fn(() => pools);
  const executor = new PgReadOnlySqlExecutor({
    targets: registry,
    poolsFor,
    expectedLoginFor: () => LOGIN,
  });
  return { statements, poolsFor, executor };
}

describe('PgReadOnlySqlExecutor with a fake client', () => {
  it('returns forbidden for an unknown target before any connection is opened', async () => {
    const { executor, poolsFor, statements } = harness();
    const result = await executor.run({ ...TARGET, key: 'elsewhere' }, 'SELECT 1', { maxRows: 5 });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(poolsFor).not.toHaveBeenCalled();
    expect(statements).toHaveLength(0);
  });

  it('begins read-only with a statement timeout and always ends with a rollback', async () => {
    const { executor, statements } = harness({ rows: [{ id: 1 }] });
    const result = await executor.run(TARGET, 'SELECT id FROM notes;', { maxRows: 5 });
    expect(result.ok && result.value.rowCount).toBe(1);
    const texts = statements.map((statement) => statement.sql);
    expect(texts[0]).toBe('BEGIN READ ONLY');
    expect(texts[1]).toBe(`SET LOCAL statement_timeout = ${SQL_STATEMENT_TIMEOUT_MS}`);
    expect(texts.at(-1)).toBe('ROLLBACK');
  });

  it('returns at most maxRows rows and marks the result truncated', async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    const { executor } = harness({ rows });
    const result = await executor.run(TARGET, 'SELECT id FROM notes', { maxRows: 3 });
    expect(result.ok && result.value).toEqual({
      columns: ['id'],
      rows: [[1], [2], [3]],
      rowCount: 3,
      truncated: true,
    });
  });

  it('returns forbidden and rolls back when the session is not read-only', async () => {
    const { executor, statements } = harness({ readOnly: 'off' });
    const result = await executor.run(TARGET, 'SELECT 1', { maxRows: 5 });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(statements.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('returns forbidden when the session user is not the read-only login', async () => {
    const { executor } = harness({ user: 'ws_acme_core_app' });
    const result = await executor.run(TARGET, 'SELECT 1', { maxRows: 5 });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('rejects a multi-statement string without sending it', async () => {
    const { executor, statements } = harness();
    const result = await executor.run(TARGET, 'SELECT 1; DELETE FROM notes', { maxRows: 5 });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(statements).toHaveLength(0);
  });

  it('maps a canceled statement to timeout and a privilege failure to forbidden', async () => {
    const timeout = await harness({
      failOn: { pattern: /^SELECT \* FROM/, code: '57014' },
    }).executor.run(TARGET, 'SELECT 1', { maxRows: 5 });
    expect(!timeout.ok && timeout.error.code).toBe('timeout');
    const denied = await harness({
      failOn: { pattern: /^SELECT \* FROM/, code: '42501' },
    }).executor.run(TARGET, 'SELECT 1', { maxRows: 5 });
    expect(!denied.ok && denied.error.code).toBe('forbidden');
  });

  it('explains under the same read-only transaction', async () => {
    const { executor, statements } = harness();
    const result = await executor.explain(TARGET, 'SELECT 1');
    expect(result.ok).toBe(true);
    expect(statements.some((statement) => statement.sql.startsWith('EXPLAIN (FORMAT TEXT)'))).toBe(
      true,
    );
    expect(statements[0]?.sql).toBe('BEGIN READ ONLY');
    expect(statements.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('reports only a hash and the row count to the audit callback', async () => {
    const audits: unknown[] = [];
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const pool: PostgresPool = {
      connect: () => Promise.resolve(new FakeClient(statements, { rows: [{ id: 1 }] })),
      end: () => Promise.resolve(),
    };
    const db = new Kysely<Record<string, never>>({
      dialect: new PostgresDialect({ pool: () => Promise.resolve(pool) }),
    });
    const executor = new PgReadOnlySqlExecutor({
      targets: registry,
      poolsFor: () => ({
        withSqlRoConn: <T>(fn: (conn: SqlRoConn) => Promise<Result<T>>) =>
          fn(db as unknown as SqlRoConn),
      }),
      expectedLoginFor: () => LOGIN,
      onExecuted: (audit) => audits.push(audit),
    });
    await executor.run(TARGET, 'SELECT secret FROM notes', { maxRows: 5 });
    expect(JSON.stringify(audits)).not.toContain('secret');
    expect(audits).toHaveLength(1);
    expect((audits[0] as { sqlHash: string }).sqlHash.startsWith('sha256:')).toBe(true);
    expect((audits[0] as { rowCount: number }).rowCount).toBe(1);
  });
});

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

describe.skipIf(databaseUrl === undefined)('PgReadOnlySqlExecutor against a database', () => {
  async function liveExecutor(): Promise<{
    executor: PgReadOnlySqlExecutor;
    close: () => Promise<void>;
  }> {
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    const db = new Kysely<Record<string, never>>({
      dialect: new PostgresDialect({ pool: () => Promise.resolve(pool) }),
    });
    const who = await sql<{ current_user: string }>`SELECT current_user`.execute(db);
    const login = who.rows[0]?.current_user ?? '';
    const executor = new PgReadOnlySqlExecutor({
      targets: registry,
      poolsFor: () => ({
        withSqlRoConn: <T>(fn: (conn: SqlRoConn) => Promise<Result<T>>) =>
          fn(db as unknown as SqlRoConn),
      }),
      expectedLoginFor: () => login,
    });
    return { executor, close: () => db.destroy() };
  }

  it('caps rows and marks the result truncated', async () => {
    const { executor, close } = await liveExecutor();
    const result = await executor.run(TARGET, 'SELECT g FROM generate_series(1, 50) AS g', {
      maxRows: 10,
    });
    expect(result.ok && result.value.rowCount).toBe(10);
    expect(result.ok && result.value.truncated).toBe(true);
    await close();
  });

  it('rejects a multi-statement string', async () => {
    const { executor, close } = await liveExecutor();
    const result = await executor.run(TARGET, 'SELECT 1; SELECT 2', { maxRows: 10 });
    expect(result.ok).toBe(false);
    await close();
  });

  it('returns timeout when the statement outlives the timeout', async () => {
    const { executor, close } = await liveExecutor();
    const result = await executor.run(TARGET, 'SELECT pg_sleep(30)', { maxRows: 10 });
    expect(!result.ok && result.error.code).toBe('timeout');
    await close();
  }, 30_000);
});
