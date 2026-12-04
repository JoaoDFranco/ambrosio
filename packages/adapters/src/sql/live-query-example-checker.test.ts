// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';

import type { SqlRunResult, SqlTargetRegistry } from '@ambrosio/app-platform';
import type { SqlTarget } from '@ambrosio/domain-platform';
import { ok, type Result } from '@ambrosio/kernel';

import {
  LiveQueryExampleChecker,
  type LiveQueryExampleCheckerDeps,
} from './live-query-example-checker.js';

const WORKSPACE: SqlTarget = {
  key: 'workspace',
  kind: 'ambrosio',
  allowedTables: ['public.orders'],
  approved: true,
  holdsCustomerData: false,
};
const STAGING: SqlTarget = { ...WORKSPACE, key: 'staging', kind: 'non_production' };
const PRODUCTION: SqlTarget = { ...WORKSPACE, key: 'prod', kind: 'non_production' };

const targets: SqlTargetRegistry = {
  list: () => [WORKSPACE, STAGING, PRODUCTION],
  resolve: (key) => [WORKSPACE, STAGING, PRODUCTION].find((target) => target.key === key) ?? null,
};

const CATALOGUE: Readonly<Record<string, readonly string[]>> = {
  orders: ['id', 'status', 'customer_id', 'total'],
  customers: ['id', 'name'],
};

function answer(sql: string): SqlRunResult {
  const hit = (matches: boolean): SqlRunResult => ({
    columns: ['?column?'],
    rows: matches ? [[1]] : [],
    rowCount: matches ? 1 : 0,
    truncated: false,
  });
  const tableOnly = /lower\(table_name\) = '(\w+)'$/.exec(sql.replace(/ LIMIT 1$/, ''));
  if (tableOnly !== null) {
    return hit(CATALOGUE[tableOnly[1] ?? ''] !== undefined);
  }
  const pair = /lower\(table_name\) = '(\w+)' AND lower\(column_name\) = '(\w+)'/.exec(sql);
  if (pair !== null) {
    return hit(CATALOGUE[pair[1] ?? '']?.includes(pair[2] ?? '') === true);
  }
  const unqualified = /IN \(([^)]*)\) AND lower\(column_name\) = '(\w+)'/.exec(sql);
  if (unqualified !== null) {
    const tables = (unqualified[1] ?? '').split(',').map((part) => part.trim().replaceAll("'", ''));
    return hit(tables.some((table) => CATALOGUE[table]?.includes(unqualified[2] ?? '') === true));
  }
  if (sql.includes(`"status" = 'shipped'`)) {
    return hit(true);
  }
  return hit(false);
}

function build(options: { readonly on?: boolean } = {}): {
  readonly checker: LiveQueryExampleChecker;
  readonly run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn((_target: SqlTarget, sql: string): Promise<Result<SqlRunResult>> =>
    Promise.resolve(ok(answer(sql))),
  );
  const deps: LiveQueryExampleCheckerDeps = {
    toggles: { isOn: () => options.on ?? true },
    executor: { run },
    targets,
    workspaceTargetKey: 'workspace',
    allowlist: [
      { key: 'staging', environment: 'staging' },
      { key: 'prod', environment: 'production' },
    ],
  };
  return { checker: new LiveQueryExampleChecker(deps), run };
}

describe('LiveQueryExampleChecker', () => {
  it('returns static_only without any query when sql.execute is off', async () => {
    const { checker, run } = build({ on: false });
    const result = await checker.check({
      unitKey: 'q1',
      sql: 'SELECT id FROM orders',
      targetKey: 'workspace',
    });
    expect(result.ok && result.value).toEqual({ mode: 'static_only' });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a production target and never runs a query', async () => {
    const { checker, run } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: 'SELECT id FROM orders',
      targetKey: 'prod',
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a target that is neither the workspace database nor allowlisted', async () => {
    const { checker, run } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: 'SELECT 1 FROM orders',
      targetKey: 'other',
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(run).not.toHaveBeenCalled();
  });

  it('passes a query whose tables, columns and filter value exist', async () => {
    const { checker } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: "SELECT id, total FROM orders WHERE status = 'shipped'",
      targetKey: 'staging',
    });
    expect(result.ok && result.value).toEqual({ mode: 'live', status: 'pass', findings: [] });
  });

  it('fails at the database layer when a column does not exist', async () => {
    const { checker } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: 'SELECT missing FROM orders',
      targetKey: 'workspace',
    });
    expect(result.ok && result.value).toMatchObject({
      mode: 'live',
      status: 'fail',
      layer: 'database',
    });
  });

  it('fails when a literal filter value is absent from the data', async () => {
    const { checker } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: "SELECT id FROM orders WHERE status = 'nonexistent'",
      targetKey: 'workspace',
    });
    expect(result.ok && result.value).toMatchObject({ status: 'fail', layer: 'database' });
  });

  it('fails at the knowledge layer when a join is not an accepted relation', async () => {
    const { checker } = build();
    const sql = 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id';
    const rejected = await checker.check({
      unitKey: 'q1',
      sql,
      targetKey: 'workspace',
      acceptedRelations: [],
    });
    expect(rejected.ok && rejected.value).toMatchObject({ status: 'fail', layer: 'knowledge' });
    const accepted = await checker.check({
      unitKey: 'q1',
      sql,
      targetKey: 'workspace',
      acceptedRelations: [
        {
          left: { table: 'orders', column: 'customer_id' },
          right: { table: 'customers', column: 'id' },
        },
      ],
    });
    expect(accepted.ok && accepted.value).toMatchObject({ status: 'pass' });
  });

  it('fails without a query when the SQL cannot be parsed', async () => {
    const { checker, run } = build();
    const result = await checker.check({
      unitKey: 'q1',
      sql: 'SELEC nope',
      targetKey: 'workspace',
    });
    expect(result.ok && result.value).toMatchObject({ status: 'fail', layer: 'knowledge' });
    expect(run).not.toHaveBeenCalled();
  });
});
