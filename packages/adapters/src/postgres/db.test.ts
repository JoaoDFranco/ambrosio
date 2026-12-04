// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { DatabaseError } from 'pg';

import {
  createDatabase,
  DEFAULT_POOL_MAX,
  DEFAULT_POOL_WAIT_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  mapPgError,
  pingDatabase,
  scrubDatabaseErrorMessage,
} from './db.js';

function pgError(code: string, extra: Partial<DatabaseError> = {}): DatabaseError {
  return { code, message: 'driver error', name: 'error', ...extra } as DatabaseError;
}

describe('mapPgError', () => {
  it('maps 23505 to conflict, 40001 to retryable conflict, 57014 to timeout and ECONNREFUSED to unavailable', () => {
    const unique = mapPgError(pgError('23505', { constraint: 'job_dedupe_active_idx' }));
    expect(unique.code).toBe('conflict');
    expect(unique.details).toEqual({ constraint: 'job_dedupe_active_idx' });

    const retryable = mapPgError(pgError('40001'));
    expect(retryable.code).toBe('conflict');
    expect(retryable.details).toEqual({ retryable: true });

    const timeout = mapPgError(pgError('57014'));
    expect(timeout.code).toBe('timeout');

    const refused = mapPgError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' });
    expect(refused.code).toBe('unavailable');
  });

  it('maps 42501 insufficient privilege and row-level security violations to forbidden', () => {
    const denied = mapPgError(
      pgError('42501', { message: 'permission denied for table knowledge_unit' }),
    );
    expect(denied.code).toBe('forbidden');
    expect(denied.message).toBe('database permission denied');

    const rowSecurity = mapPgError(
      pgError('42501', { message: 'new row violates row-level security policy for table "unit"' }),
    );
    expect(rowSecurity.code).toBe('forbidden');
  });

  it('maps a pool wait that ran out of time to timeout without echoing driver text', () => {
    const waited = mapPgError(new Error('timeout exceeded when trying to connect'));
    expect(waited.code).toBe('timeout');
    expect(waited.message).toBe('timed out waiting for a database connection');
  });

  it('maps a connection attempt that timed out to unavailable', () => {
    const connecting = mapPgError(new Error('Connection terminated due to connection timeout'));
    expect(connecting.code).toBe('unavailable');
  });

  it('keeps unrelated driver errors as external_failed', () => {
    const other = mapPgError(new Error('timeout exceeded when trying to connect to the cache'));
    expect(other.code).toBe('external_failed');
  });
});

describe('createDatabase', () => {
  it('never puts the connection string password into scrubbed error text', () => {
    const connectionString =
      'postgres://ambrosio_app:super-secret-password@127.0.0.1:5432/ambrosio_test';
    const scrubbed = scrubDatabaseErrorMessage(
      `connection failed for postgres://ambrosio_app:super-secret-password@127.0.0.1:5432/ambrosio_test`,
      connectionString,
    );
    expect(scrubbed).not.toContain('super-secret-password');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('applies default pool and statement timeout constants', () => {
    expect(DEFAULT_POOL_MAX).toBeGreaterThan(0);
    expect(DEFAULT_STATEMENT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_POOL_WAIT_TIMEOUT_MS).toBe(5_000);
  });
});

const configuredTestUrl = process.env.AMBROSIO_TEST_DATABASE_URL;
const dbDescribe = configuredTestUrl ? describe : describe.skip;

dbDescribe('[db] pingDatabase', () => {
  it('succeeds against AMBROSIO_TEST_DATABASE_URL', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    try {
      const result = await pingDatabase(handle.db);
      expect(result.ok).toBe(true);
    } finally {
      await handle.close();
    }
  });
});
