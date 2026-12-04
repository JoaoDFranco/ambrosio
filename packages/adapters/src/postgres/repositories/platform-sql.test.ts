// SPDX-License-Identifier: Apache-2.0
import type { StoredSqlQuery } from '@ambrosio/app-platform';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { EXECUTED_CHECK, PgSqlQueryRepository } from './platform-sql.js';
import { RepositoryFailure, errOf } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

function query(overrides: Partial<StoredSqlQuery> = {}): StoredSqlQuery {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    question: 'How many rows?',
    sql: 'SELECT 1 LIMIT 1',
    dialect: 'postgresql',
    target: 'ambrosio',
    validation: {
      statementType: 'select',
      tables: [],
      limit: 1,
      target: 'ambrosio',
      sqlHash: `sha256:${'c'.repeat(64)}`,
    },
    executed: false,
    executedAt: null,
    rowCount: null,
    approvalId: null,
    verifiedUnitId: null,
    ...overrides,
  };
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe('PgSqlQueryRepository without a database', () => {
  it('reports approval_required for an executed query with no approval', async () => {
    const repository = new PgSqlQueryRepository();
    const failure = await repository
      .insert({ __brand: 'Tx' }, query({ executed: true, executedAt: '2030-01-01T00:00:00.000Z' }))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepositoryFailure);
    expect((failure as RepositoryFailure).failure.code).toBe('approval_required');
  });
});

describe.skipIf(!databaseUrl)('PgSqlQueryRepository', () => {
  it('stores and reads back a drafted query without executing it', async () => {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    const repository = new PgSqlQueryRepository();
    try {
      const found = await new PgUnitOfWork(handle.db)
        .run(async (tx) => {
          await repository.insert(tx, query());
          throw new Rollback(await repository.findById(tx, query().id));
        })
        .catch((error: unknown) => {
          if (error instanceof Rollback) {
            return error.outcome as StoredSqlQuery | null;
          }
          throw error;
        });
      expect(found).toEqual(query());
    } finally {
      await handle.close();
    }
  });

  it('maps the executed-needs-approval CHECK of the table to approval_required', async () => {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      const outcome = await new PgUnitOfWork(handle.db)
        .run(async (tx) => {
          try {
            await txOf(tx)
              .insertInto('public.sql_query')
              .values({
                id: query().id,
                question: 'q',
                target: 'ambrosio',
                executed: true,
              })
              .execute();
            throw new Rollback(null);
          } catch (error) {
            const mapped = errOf(error, EXECUTED_CHECK);
            throw new Rollback(mapped.ok ? null : mapped.error.code);
          }
        })
        .catch((error: unknown) => {
          if (error instanceof Rollback) {
            return error.outcome as string | null;
          }
          throw error;
        });
      expect(outcome).toBe('approval_required');
    } finally {
      await handle.close();
    }
  });
});
