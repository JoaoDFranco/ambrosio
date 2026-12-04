// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL store for text-to-SQL history. Runs on the app pool inside the caller's transaction.
 * It stores the question and the SQL text and never executes either; the table CHECK requires an
 * approval and a timestamp for every row marked executed.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { SqlQueryRepository, StoredSqlQuery } from '@ambrosio/app-platform';
import { Type } from '@sinclair/typebox';
import type { Insertable, Selectable } from 'kysely';

import type { SqlQueryTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  type ConstraintRule,
  decodeStored,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

const ValidationSchema = Type.Object({
  statementType: Type.Literal('select'),
  tables: Type.Array(Type.String()),
  limit: Type.Number(),
  target: Type.String(),
  sqlHash: Type.String(),
});

export const EXECUTED_CHECK: readonly ConstraintRule[] = [
  {
    constraint: 'sql_query_check',
    code: 'approval_required',
    message: 'an executed query needs an approval and an execution time',
  },
];

function queryOf(row: Selectable<SqlQueryTable>): StoredSqlQuery {
  const validation = unwrapStored(decodeStored(ValidationSchema, row.validation, 'SQL validation'));
  if (row.sql === null || row.dialect !== 'postgresql') {
    throwFailure('schema_mismatch', 'stored SQL query is incomplete');
  }
  return {
    id: row.id,
    question: row.question,
    sql: row.sql,
    dialect: 'postgresql',
    target: row.target,
    validation,
    executed: row.executed,
    executedAt: row.executed_at === null ? null : isoOf(row.executed_at),
    rowCount: row.row_count,
    approvalId: row.approval_id,
    verifiedUnitId: row.verified_unit_id,
  };
}

function columnsOf(row: StoredSqlQuery): Omit<Insertable<SqlQueryTable>, 'id'> {
  if (row.executed && (row.approvalId === null || row.executedAt === null)) {
    throwFailure('approval_required', 'an executed query needs an approval and an execution time');
  }
  const validation = jsonbOf<NonNullable<SqlQueryTable['validation']>>(row.validation);
  if (!validation.ok) {
    throwFailure('validation_failed', 'SQL validation is not canonical JSON');
  }
  return {
    question: row.question,
    sql: row.sql,
    dialect: row.dialect,
    target: row.target,
    validation: validation.value,
    executed: row.executed,
    executed_at: row.executedAt,
    row_count: row.rowCount,
    approval_id: row.approvalId,
    verified_unit_id: row.verifiedUnitId,
  };
}

/** Kysely implementation of {@link SqlQueryRepository}; wire it with the app pool. */
export class PgSqlQueryRepository implements SqlQueryRepository {
  async insert(tx: Tx, row: StoredSqlQuery): Promise<void> {
    const columns = columnsOf(row);
    try {
      await txOf(tx)
        .insertInto('public.sql_query')
        .values({ id: row.id, ...columns })
        .execute();
    } catch (error) {
      throwMapped(error, EXECUTED_CHECK);
    }
  }

  async findById(tx: Tx, id: string): Promise<StoredSqlQuery | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.sql_query')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : queryOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async update(tx: Tx, row: StoredSqlQuery): Promise<void> {
    const columns = columnsOf(row);
    try {
      const updated = await txOf(tx)
        .updateTable('public.sql_query')
        .set({ ...columns, updated_at: new Date() })
        .where('id', '=', row.id)
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        throwFailure('not_found', 'SQL query not found');
      }
    } catch (error) {
      throwMapped(error, EXECUTED_CHECK);
    }
  }
}
