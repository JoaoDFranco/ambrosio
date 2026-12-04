// SPDX-License-Identifier: Apache-2.0
/**
 * Kysely pool factory, PostgreSQL error mapping and connectivity checks.
 * Local infrastructure and transactional storage boundaries.
 */

import { Pool, type PoolConfig } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { DatabaseError } from 'pg';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { Database } from './db-types.js';
import { redactSecrets } from '../system/logger.js';

/** Default chosen: ten connections suit local server concurrency without exhausting Postgres. */
export const DEFAULT_POOL_MAX = 10 as const;

/** Default chosen: thirty seconds keeps stuck queries from holding pool slots indefinitely. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000 as const;

/** Default chosen: five seconds of waiting for a free pooled connection before giving up. */
export const DEFAULT_POOL_WAIT_TIMEOUT_MS = 5_000 as const;

export interface DbConfig {
  readonly connectionString: string;
  readonly maxConnections?: number;
  readonly statementTimeoutMs?: number;
  /** Longest wait for a free pooled connection; waiting longer fails with a timeout. */
  readonly poolWaitTimeoutMs?: number;
  readonly applicationName?: string;
}

export interface DatabaseHandle {
  readonly db: Kysely<Database>;
  close(): Promise<void>;
}

function passwordFromConnectionString(connectionString: string): string | undefined {
  try {
    return new URL(connectionString).password || undefined;
  } catch {
    return undefined;
  }
}

function scrubConnectionSecrets(message: string, connectionString: string): string {
  let result = redactSecrets(message);
  const password = passwordFromConnectionString(connectionString);
  if (password !== undefined && password.length > 0) {
    result = result.split(password).join('[REDACTED]');
  }
  try {
    const url = new URL(connectionString);
    if (url.password.length > 0) {
      const withCredentials = `${url.username}:${url.password}@`;
      result = result.split(withCredentials).join(`${url.username}:[REDACTED]@`);
    }
  } catch {
    // ignore malformed URLs
  }
  return result;
}

function isPgDatabaseError(error: unknown): error is DatabaseError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as DatabaseError).code === 'string'
  );
}

function isConnectionError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    if (record.code === 'ECONNREFUSED') {
      return true;
    }
    if (typeof record.message === 'string' && record.message.includes('ECONNREFUSED')) {
      return true;
    }
  }
  if (isPgDatabaseError(error)) {
    const code = error.code ?? '';
    return code.startsWith('08') || code === '57P01';
  }
  return false;
}

const POOL_WAIT_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';
const CONNECT_TIMEOUT_MESSAGE = 'Connection terminated due to connection timeout';

function hasDriverMessage(error: unknown, message: string): boolean {
  return error instanceof Error && error.message === message;
}

/** Maps driver errors to the closed kernel error vocabulary. */
export function mapPgError(e: unknown): AppError {
  if (hasDriverMessage(e, POOL_WAIT_TIMEOUT_MESSAGE)) {
    return appError('timeout', 'timed out waiting for a database connection', undefined, e);
  }
  if (hasDriverMessage(e, CONNECT_TIMEOUT_MESSAGE)) {
    return appError('unavailable', 'database connection failed', undefined, e);
  }
  if (isConnectionError(e)) {
    return appError('unavailable', 'database connection failed', undefined, e);
  }
  if (isPgDatabaseError(e)) {
    const code = e.code ?? '';
    const constraint =
      typeof e.constraint === 'string' && e.constraint.length > 0 ? e.constraint : undefined;
    switch (code) {
      case '23505':
        return appError(
          'conflict',
          'unique constraint violated',
          constraint === undefined ? undefined : { constraint },
          e,
        );
      case '23503':
      case '23514':
      case '22P02':
        return appError(
          'validation_failed',
          'database constraint or type check failed',
          undefined,
          e,
        );
      case '40001':
      case '40P01':
        return appError('conflict', 'serialization or deadlock failure', { retryable: true }, e);
      case '57014':
        return appError('timeout', 'statement cancelled', undefined, e);
      case '42501':
        return appError('forbidden', 'database permission denied', undefined, e);
      default:
        if (code.startsWith('08') || code === '57P01') {
          return appError('unavailable', 'database connection failed', undefined, e);
        }
        break;
    }
  }
  const message =
    e instanceof Error ? scrubConnectionSecrets(e.message, '') : 'unexpected database error';
  return appError('external_failed', message, undefined, e);
}

function resolveStatementTimeoutMs(value: number | undefined): number {
  const ms = value ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new Error('statementTimeoutMs must be a positive integer');
  }
  return ms;
}

function resolvePoolWaitTimeoutMs(value: number | undefined): number {
  const ms = value ?? DEFAULT_POOL_WAIT_TIMEOUT_MS;
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new Error('poolWaitTimeoutMs must be a positive integer');
  }
  return ms;
}

/** Builds a typed Kysely instance backed by a pg pool. */
export function createDatabase(config: DbConfig): DatabaseHandle {
  const statementTimeoutMs = resolveStatementTimeoutMs(config.statementTimeoutMs);
  const poolWaitTimeoutMs = resolvePoolWaitTimeoutMs(config.poolWaitTimeoutMs);
  const poolConfig: PoolConfig = {
    connectionString: config.connectionString,
    max: config.maxConnections ?? DEFAULT_POOL_MAX,
    application_name: config.applicationName,
    statement_timeout: statementTimeoutMs,
    connectionTimeoutMillis: poolWaitTimeoutMs,
  };
  const pool = new Pool(poolConfig);
  // An idle client error would otherwise crash the process; pg already evicts the broken
  // client, and the next query surfaces a mapped error without leaking connection details.
  pool.on('error', () => undefined);

  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });

  return {
    db,
    async close(): Promise<void> {
      await db.destroy();
    },
  };
}

/** Runs a lightweight connectivity probe. */
export async function pingDatabase(db: Kysely<Database>): Promise<Result<void>> {
  try {
    await sql`select 1`.execute(db);
    return ok(undefined);
  } catch (error) {
    return err(mapPgError(error));
  }
}

/** Reads the server's `max_connections` limit. */
export async function readMaxConnections(db: Kysely<Database>): Promise<Result<number>> {
  try {
    const result = await sql<{ max_connections: string }>`SHOW max_connections`.execute(db);
    const limit = Number(result.rows[0]?.max_connections);
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('external_failed', 'The database did not report max_connections'));
    }
    return ok(limit);
  } catch (error) {
    return err(mapPgError(error));
  }
}

export function scrubDatabaseErrorMessage(message: string, connectionString: string): string {
  return scrubConnectionSecrets(message, connectionString);
}
