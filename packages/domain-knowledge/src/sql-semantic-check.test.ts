// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DENIED_SQL_FUNCTIONS,
  checkQueryExample,
  type ParsedStatement,
} from './sql-semantic-check';

const accepted = { tables: { orders: ['id', 'amount'], customers: ['id'] } };

function select(overrides: Partial<ParsedStatement> = {}): ParsedStatement {
  return {
    kind: 'select',
    tables: ['orders'],
    columns: [{ table: 'orders', column: 'amount' }],
    functions: ['sum'],
    ...overrides,
  };
}

function check(
  statements: readonly ParsedStatement[],
  schemaChangedTables: readonly string[] = [],
): ReturnType<typeof checkQueryExample> {
  return checkQueryExample({ statements, accepted, schemaChangedTables });
}

describe('checkQueryExample', () => {
  it('accepts one select over accepted tables and columns', () => {
    expect(check([select()]).ok).toBe(true);
  });

  it('rejects two statements and an empty list', () => {
    for (const statements of [[select(), select()], []]) {
      const result = check(statements);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });

  it.each(['insert', 'update', 'delete', 'ddl', 'other'] as const)(
    'rejects a %s statement',
    (kind) => {
      const result = check([select({ kind })]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    },
  );

  it.each([
    ...DENIED_SQL_FUNCTIONS,
    'lo_import',
    'LO_EXPORT',
    'PG_SLEEP',
    'pg_catalog.pg_sleep',
    '"PG_SLEEP"',
    'pg_catalog.lo_import',
  ])('rejects the function %s', (name) => {
      const result = check([select({ functions: [name] })]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    },
  );

  it('reports a table without a data asset at the knowledge layer', () => {
    const result = check([select({ tables: ['payments'], columns: [] })]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['layer']).toBe('knowledge');
    }
  });

  it('reports a missing column at the knowledge layer when the schema did not change', () => {
    const result = check([select({ columns: [{ table: 'orders', column: 'refund' }] })]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details).toMatchObject({ layer: 'knowledge', column: 'refund' });
    }
  });

  it('reports a missing column at the database layer after a schema change', () => {
    const result = check(
      [select({ columns: [{ table: 'orders', column: 'refund' }] })],
      ['orders'],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details).toMatchObject({ layer: 'database', table: 'orders' });
    }
  });

  it('reports a column of a table that has no data asset at the knowledge layer', () => {
    const result = check([select({ tables: [], columns: [{ table: 'payments', column: 'id' }] })]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['layer']).toBe('knowledge');
    }
  });
});
