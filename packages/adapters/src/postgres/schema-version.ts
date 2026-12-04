// SPDX-License-Identifier: Apache-2.0
/**
 * Flyway schema history evaluation and startup schema-version probe.
 * The application never migrates; it reads flyway_schema_history only.
 */

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { Kysely } from 'kysely';
import type { DatabaseError } from 'pg';

import { mapPgError } from './db.js';
import type { Database, FlywaySchemaHistoryTable } from './db-types.js';

/** Highest Flyway migration version this build expects to find applied. */
export const EXPECTED_SCHEMA_VERSION = '001' as const;

export type SchemaStatus = {
  readonly version: string;
};

export type SchemaHistoryRow = Pick<
  FlywaySchemaHistoryTable,
  'version' | 'success' | 'installed_rank'
>;

function compareVersionStrings(a: string, b: string): number {
  const aParts = a.split('.');
  const bParts = b.split('.');
  const length = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < length; i += 1) {
    const aNum = Number.parseInt(aParts[i] ?? '0', 10);
    const bNum = Number.parseInt(bParts[i] ?? '0', 10);
    if (Number.isNaN(aNum) || Number.isNaN(bNum)) {
      return a.localeCompare(b, undefined, { numeric: true });
    }
    if (aNum !== bNum) {
      return aNum - bNum;
    }
  }
  return 0;
}

function highestSuccessfulVersion(rows: readonly SchemaHistoryRow[]): string | null {
  let best: string | null = null;
  for (const row of rows) {
    if (row.version === null || row.version === undefined) {
      continue;
    }
    if (!row.success) {
      continue;
    }
    if (best === null || compareVersionStrings(row.version, best) > 0) {
      best = row.version;
    }
  }
  return best;
}

/** Pure evaluation of Flyway history rows against the expected version string. */
export function evaluateSchemaHistory(
  rows: readonly SchemaHistoryRow[],
  expected: string,
): Result<SchemaStatus> {
  const versioned = rows.filter((row) => row.version !== null && row.version !== undefined);
  if (versioned.length === 0) {
    return err(
      appError('schema_mismatch', 'no versioned migrations applied', {
        expected,
        actual: null,
        reason: 'empty',
      }),
    );
  }
  for (const row of versioned) {
    if (!row.success) {
      return err(
        appError('schema_mismatch', 'a migration failed', {
          expected,
          actual: row.version,
          reason: 'failed_migration',
        }),
      );
    }
  }
  const actual = highestSuccessfulVersion(versioned);
  if (actual === null) {
    return err(
      appError('schema_mismatch', 'no successful versioned migrations', {
        expected,
        actual: null,
        reason: 'empty',
      }),
    );
  }
  if (actual !== expected) {
    const reason = compareVersionStrings(actual, expected) < 0 ? 'behind' : 'ahead';
    return err(
      appError('schema_mismatch', 'schema version mismatch', {
        expected,
        actual,
        reason,
      }),
    );
  }
  return ok({ version: actual });
}

function isUndefinedTable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as DatabaseError;
  return record.code === '42P01';
}

/** Reads flyway_schema_history and compares it to the expected schema version. */
export async function checkSchemaVersion(
  db: Kysely<Database>,
  expected: string = EXPECTED_SCHEMA_VERSION,
): Promise<Result<SchemaStatus>> {
  try {
    const rows = await db
      .selectFrom('public.flyway_schema_history')
      .select(['version', 'success', 'installed_rank'])
      .orderBy('installed_rank', 'asc')
      .execute();
    return evaluateSchemaHistory(rows, expected);
  } catch (error) {
    if (isUndefinedTable(error)) {
      return err(
        appError('schema_mismatch', 'flyway_schema_history is missing', {
          expected,
          actual: null,
          reason: 'not_migrated',
        }),
      );
    }
    const mapped = mapPgError(error);
    if (mapped.code === 'unavailable') {
      return err(mapped);
    }
    return err(mapped);
  }
}
