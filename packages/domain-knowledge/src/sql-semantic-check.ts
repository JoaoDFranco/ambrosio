// SPDX-License-Identifier: Apache-2.0
// Semantic check of a query example over a parsed statement summary supplied by an adapter.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export const DENIED_SQL_FUNCTIONS = [
  'pg_sleep',
  'dblink',
  'dblink_exec',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'copy',
  'pg_terminate_backend',
  'pg_cancel_backend',
] as const;

export type ParsedStatement = {
  readonly kind: 'select' | 'insert' | 'update' | 'delete' | 'ddl' | 'other';
  readonly tables: readonly string[];
  readonly columns: readonly { readonly table: string; readonly column: string }[];
  readonly functions: readonly string[];
};

export type QueryExampleCheckInput = {
  readonly statements: readonly ParsedStatement[];
  readonly accepted: { readonly tables: Readonly<Record<string, readonly string[]>> };
  readonly schemaChangedTables: readonly string[];
};

function normalizeFunctionName(name: string): string {
  let trimmed = name.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1);
  }
  const base = trimmed.includes('.') ? (trimmed.split('.').at(-1) ?? trimmed) : trimmed;
  return base.toLowerCase();
}

function isDeniedFunction(name: string): boolean {
  const lower = normalizeFunctionName(name);
  return (DENIED_SQL_FUNCTIONS as readonly string[]).includes(lower) || lower.startsWith('lo_');
}

/** Requires one read-only select over accepted data assets and no denied function. */
export function checkQueryExample(input: QueryExampleCheckInput): Result<void, AppError> {
  const [statement, ...rest] = input.statements;
  if (statement === undefined || rest.length > 0) {
    return err(
      appError('validation_failed', 'a query example must be exactly one statement', {
        statements: input.statements.length,
      }),
    );
  }
  if (statement.kind !== 'select') {
    return err(appError('forbidden', `a query example must be a select, not ${statement.kind}`));
  }
  const denied = statement.functions.filter(isDeniedFunction);
  if (denied.length > 0) {
    return err(
      appError('forbidden', 'a query example uses a denied function', { functions: denied }),
    );
  }
  const changed = new Set(input.schemaChangedTables);
  for (const table of statement.tables) {
    if (input.accepted.tables[table] === undefined) {
      return err(
        appError('validation_failed', `table ${table} has no accepted data asset`, {
          layer: 'knowledge',
          table,
        }),
      );
    }
  }
  for (const { table, column } of statement.columns) {
    const columns = input.accepted.tables[table];
    if (columns === undefined) {
      return err(
        appError('validation_failed', `table ${table} has no accepted data asset`, {
          layer: 'knowledge',
          table,
        }),
      );
    }
    if (!columns.includes(column)) {
      const layer = changed.has(table) ? 'database' : 'knowledge';
      return err(
        appError(
          'validation_failed',
          `column ${table}.${column} is not in the accepted data asset`,
          {
            layer,
            table,
            column,
          },
        ),
      );
    }
  }
  return ok(undefined);
}
