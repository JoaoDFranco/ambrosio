// SPDX-License-Identifier: Apache-2.0
// Executes generated SQL read-only: a read-only transaction on the `sql_ro` login pool, a
// statement timeout, a row cap, and a rollback in every case. SQL text and rows are never logged.

import { sql } from 'kysely';

import type {
  ReadOnlySqlExecutor,
  SqlExplainPlan,
  SqlRunResult,
  SqlTargetRegistry,
} from '@ambrosio/app-platform';
import type { SqlTarget } from '@ambrosio/domain-platform';
import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';

import { mapPgError } from '../postgres/db.js';
import type { RolePoolRegistry, SqlRoConn } from '../postgres/role-pools.js';

/** Statement timeout applied inside every read-only transaction, in milliseconds. */
export const SQL_STATEMENT_TIMEOUT_MS = 10_000;

/** Default chosen: a hundred rows is enough to review a result and bounds memory use. */
export const SQL_MAX_ROWS_DEFAULT = 100;

const SQLSTATE_QUERY_CANCELED = '57014';
const SQLSTATE_INSUFFICIENT_PRIVILEGE = '42501';

export type SqlExecutionAudit = {
  readonly sqlHash: string;
  readonly rowCount: number;
};

export type PgReadOnlySqlExecutorDeps = {
  readonly targets: SqlTargetRegistry;
  /** The pool registry of the database a target lives in, or null when none is wired for it. */
  readonly poolsFor: (target: SqlTarget) => Pick<RolePoolRegistry, 'withSqlRoConn'> | null;
  /** The `sql_ro` login the connected session must report for a target. */
  readonly expectedLoginFor: (target: SqlTarget) => string;
  /** Receives the hash and row count of each run; the SQL text is never passed on. */
  readonly onExecuted?: (audit: SqlExecutionAudit) => void;
};

function sqlStateOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function mapExecutionError(error: unknown): AppError {
  const state = sqlStateOf(error);
  if (state === SQLSTATE_QUERY_CANCELED) {
    return appError('timeout', 'query exceeded the statement timeout');
  }
  if (state === SQLSTATE_INSUFFICIENT_PRIVILEGE) {
    return appError('forbidden', 'the read-only role may not read this object');
  }
  return mapPgError(error);
}

/** Removes trailing semicolons and rejects any other semicolon so one statement is sent. */
function singleStatement(statement: string): Result<string> {
  const trimmed = statement
    .trim()
    .replace(/;+\s*$/, '')
    .trim();
  if (trimmed.length === 0) {
    return err(appError('validation_failed', 'SQL must not be empty'));
  }
  if (trimmed.includes(';')) {
    return err(appError('forbidden', 'only a single statement may be executed'));
  }
  return ok(trimmed);
}

export class PgReadOnlySqlExecutor implements ReadOnlySqlExecutor {
  readonly #deps: PgReadOnlySqlExecutorDeps;

  constructor(deps: PgReadOnlySqlExecutorDeps) {
    this.#deps = deps;
  }

  async explain(target: SqlTarget, statement: string): Promise<Result<SqlExplainPlan>> {
    const single = singleStatement(statement);
    if (!single.ok) {
      return single;
    }
    const executed = await this.#withReadOnly(target, async (conn) => {
      await sql`EXPLAIN (FORMAT TEXT) ${sql.raw(single.value)}`.execute(conn);
      return ok<SqlExplainPlan>({ ok: true });
    });
    if (executed.ok) {
      this.#deps.onExecuted?.({ sqlHash: hashPayload(single.value), rowCount: 0 });
    }
    return executed;
  }

  async run(
    target: SqlTarget,
    statement: string,
    options: { readonly maxRows: number },
  ): Promise<Result<SqlRunResult>> {
    if (!Number.isSafeInteger(options.maxRows) || options.maxRows <= 0) {
      return err(appError('validation_failed', 'maxRows must be a positive integer'));
    }
    const single = singleStatement(statement);
    if (!single.ok) {
      return single;
    }
    const registered = this.#deps.targets.resolve(target.key);
    const cap = Math.min(options.maxRows, registered?.maxRows ?? options.maxRows);
    const executed = await this.#withReadOnly(target, async (conn) => {
      const fetched = await sql<
        Record<string, unknown>
      >`SELECT * FROM (${sql.raw(single.value)}) AS q LIMIT ${cap + 1}`.execute(conn);
      const truncated = fetched.rows.length > cap;
      const rows = truncated ? fetched.rows.slice(0, cap) : fetched.rows;
      const columns = rows.length === 0 ? [] : Object.keys(rows[0] ?? {});
      return ok<SqlRunResult>({
        columns,
        rows: rows.map((row) => columns.map((column) => row[column])),
        rowCount: rows.length,
        truncated,
      });
    });
    if (executed.ok) {
      this.#deps.onExecuted?.({
        sqlHash: hashPayload(single.value),
        rowCount: executed.value.rowCount,
      });
    }
    return executed;
  }

  async #withReadOnly<T>(
    target: SqlTarget,
    body: (conn: SqlRoConn) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    if (this.#deps.targets.resolve(target.key) === null) {
      return err(appError('forbidden', 'SQL target is not registered'));
    }
    const pools = this.#deps.poolsFor(target);
    if (pools === null) {
      return err(appError('forbidden', 'No read-only connection is configured for this target'));
    }
    const expectedLogin = this.#deps.expectedLoginFor(target);
    return pools.withSqlRoConn((conn) =>
      conn.connection().execute(async (pinned) => {
        const connection = pinned as unknown as SqlRoConn;
        let began = false;
        try {
          await sql`BEGIN READ ONLY`.execute(connection);
          began = true;
          await sql
            .raw(`SET LOCAL statement_timeout = ${SQL_STATEMENT_TIMEOUT_MS}`)
            .execute(connection);
          const readOnly = await sql<{
            transaction_read_only: string;
          }>`SHOW transaction_read_only`.execute(connection);
          if (readOnly.rows[0]?.transaction_read_only !== 'on') {
            return err(appError('forbidden', 'session is not read-only'));
          }
          const who = await sql<{ current_user: string }>`SELECT current_user`.execute(connection);
          if (who.rows[0]?.current_user !== expectedLogin) {
            return err(appError('forbidden', 'session is not the read-only login'));
          }
          return await body(connection);
        } catch (error) {
          return err(mapExecutionError(error));
        } finally {
          if (began) {
            await sql`ROLLBACK`.execute(connection).catch(() => undefined);
          }
        }
      }),
    );
  }
}
