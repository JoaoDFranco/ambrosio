// SPDX-License-Identifier: Apache-2.0
// Checks a query example against a live database: referenced tables and columns exist, literal
// filter values occur in the data and joins follow accepted relations. It runs only through the
// read-only executor, only on the workspace's own database or an explicitly allowed
// non-production target, and it never writes. A failure is reported to the caller as findings.

import type { ReadOnlySqlExecutor, SqlTargetRegistry } from '@ambrosio/app-platform';
import type { ToggleReader } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import sqlParserPkg from 'node-sql-parser';

import { SQL_MAX_ROWS_DEFAULT } from './readonly-executor.js';

const { Parser } = sqlParserPkg;

const PARSER_OPTIONS = { database: 'PostgresQL' } as const;

const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type AllowlistedTarget = {
  readonly key: string;
  readonly environment: 'production' | 'staging' | 'development' | 'test';
};

export type AcceptedRelation = {
  readonly left: { readonly table: string; readonly column: string };
  readonly right: { readonly table: string; readonly column: string };
};

export type LiveCheckFinding = {
  readonly layer: 'knowledge' | 'database';
  readonly message: string;
};

export type LiveCheckResult =
  | { readonly mode: 'static_only' }
  | {
      readonly mode: 'live';
      readonly status: 'pass' | 'fail';
      readonly layer?: 'knowledge' | 'database';
      readonly findings: readonly LiveCheckFinding[];
    };

export type LiveQueryExampleCheckerDeps = {
  readonly toggles: Pick<ToggleReader, 'isOn'>;
  readonly executor: Pick<ReadOnlySqlExecutor, 'run'>;
  readonly targets: SqlTargetRegistry;
  /** Key of the workspace's own database target. */
  readonly workspaceTargetKey: string;
  /** Other targets that may be checked, each with its environment. */
  readonly allowlist: readonly AllowlistedTarget[];
};

type Reference = { readonly table: string; readonly column: string };

type LiteralFilter = { readonly table: string; readonly column: string; readonly literal: string };

type Analysis = {
  readonly tables: readonly string[];
  readonly columns: readonly Reference[];
  readonly unqualifiedColumns: readonly string[];
  readonly filters: readonly LiteralFilter[];
  readonly joins: readonly { readonly left: Reference; readonly right: Reference }[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function columnName(ref: Record<string, unknown>): string | null {
  const column = ref['column'];
  if (typeof column === 'string') {
    return column;
  }
  if (isRecord(column) && isRecord(column['expr']) && typeof column['expr']['value'] === 'string') {
    return column['expr']['value'];
  }
  return null;
}

function sqlLiteral(node: unknown): string | null {
  if (!isRecord(node)) {
    return null;
  }
  const type = node['type'];
  const value = node['value'];
  if ((type === 'single_quote_string' || type === 'string') && typeof value === 'string') {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function collectEqualities(node: unknown, found: Record<string, unknown>[]): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectEqualities(item, found);
    }
    return;
  }
  if (!isRecord(node)) {
    return;
  }
  if (node['type'] === 'binary_expr' && node['operator'] === '=') {
    found.push(node);
  }
  collectEqualities(node['left'], found);
  collectEqualities(node['right'], found);
}

function analyse(ast: Record<string, unknown>): Analysis | null {
  if (ast['type'] !== 'select' || !Array.isArray(ast['from'])) {
    return null;
  }
  const aliases = new Map<string, string>();
  const tables: string[] = [];
  for (const entry of ast['from']) {
    if (!isRecord(entry) || typeof entry['table'] !== 'string') {
      return null;
    }
    const table = entry['table'].toLowerCase();
    tables.push(table);
    aliases.set(table, table);
    if (typeof entry['as'] === 'string') {
      aliases.set(entry['as'].toLowerCase(), table);
    }
  }
  const outputAliases = new Set<string>();
  if (Array.isArray(ast['columns'])) {
    for (const column of ast['columns']) {
      if (isRecord(column) && typeof column['as'] === 'string') {
        outputAliases.add(column['as'].toLowerCase());
      }
    }
  }
  const resolve = (ref: Record<string, unknown>): Reference | null => {
    const name = columnName(ref);
    if (name === null) {
      return null;
    }
    const qualifier = typeof ref['table'] === 'string' ? ref['table'].toLowerCase() : null;
    if (qualifier === null) {
      const only = tables.length === 1 ? tables[0] : undefined;
      return only === undefined ? null : { table: only, column: name.toLowerCase() };
    }
    const table = aliases.get(qualifier);
    return table === undefined ? null : { table, column: name.toLowerCase() };
  };

  const columns: Reference[] = [];
  const unqualified: string[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    if (node['type'] === 'column_ref') {
      const name = columnName(node);
      if (name !== null && name !== '*') {
        const resolved = resolve(node);
        const key =
          `${typeof node['table'] === 'string' ? node['table'] : ''}.${name}`.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          if (resolved !== null) {
            columns.push(resolved);
          } else if (node['table'] === null || node['table'] === undefined) {
            if (!outputAliases.has(name.toLowerCase())) {
              unqualified.push(name.toLowerCase());
            }
          }
        }
      }
      return;
    }
    for (const value of Object.values(node)) {
      visit(value);
    }
  };
  visit(ast['columns']);
  visit(ast['where']);
  visit(ast['groupby']);
  visit(ast['orderby']);
  visit(ast['from']);

  const filters: LiteralFilter[] = [];
  const equalities: Record<string, unknown>[] = [];
  collectEqualities(ast['where'], equalities);
  for (const equality of equalities) {
    const left = equality['left'];
    const right = equality['right'];
    const [ref, literalNode] =
      isRecord(left) && left['type'] === 'column_ref' ? [left, right] : [right, left];
    if (!isRecord(ref) || ref['type'] !== 'column_ref') {
      continue;
    }
    const literal = sqlLiteral(literalNode);
    const resolved = resolve(ref);
    if (literal !== null && resolved !== null) {
      filters.push({ ...resolved, literal });
    }
  }

  const joins: { left: Reference; right: Reference }[] = [];
  for (const entry of ast['from']) {
    if (!isRecord(entry) || !isRecord(entry['on'])) {
      continue;
    }
    const onEqualities: Record<string, unknown>[] = [];
    collectEqualities(entry['on'], onEqualities);
    for (const equality of onEqualities) {
      const left = equality['left'];
      const right = equality['right'];
      if (
        isRecord(left) &&
        isRecord(right) &&
        left['type'] === 'column_ref' &&
        right['type'] === 'column_ref'
      ) {
        const leftRef = resolve(left);
        const rightRef = resolve(right);
        if (leftRef !== null && rightRef !== null) {
          joins.push({ left: leftRef, right: rightRef });
        }
      }
    }
  }
  return { tables, columns, unqualifiedColumns: unqualified, filters, joins };
}

function relationAccepted(
  join: { readonly left: Reference; readonly right: Reference },
  accepted: readonly AcceptedRelation[],
): boolean {
  const same = (a: Reference, b: { table: string; column: string }): boolean =>
    a.table === b.table.toLowerCase() && a.column === b.column.toLowerCase();
  return accepted.some(
    (relation) =>
      (same(join.left, relation.left) && same(join.right, relation.right)) ||
      (same(join.left, relation.right) && same(join.right, relation.left)),
  );
}

export class LiveQueryExampleChecker {
  readonly #deps: LiveQueryExampleCheckerDeps;

  constructor(deps: LiveQueryExampleCheckerDeps) {
    this.#deps = deps;
  }

  async check(input: {
    readonly unitKey: string;
    readonly sql: string;
    readonly targetKey: string;
    readonly acceptedRelations?: readonly AcceptedRelation[];
  }): Promise<Result<LiveCheckResult>> {
    if (!this.#deps.toggles.isOn('sql.execute')) {
      return ok({ mode: 'static_only' });
    }
    const isWorkspace = input.targetKey === this.#deps.workspaceTargetKey;
    const allowed = this.#deps.allowlist.find((entry) => entry.key === input.targetKey);
    if (!isWorkspace && (allowed === undefined || allowed.environment === 'production')) {
      return err(
        appError(
          'forbidden',
          'Live checks run only on the workspace database or a non-production target',
        ),
      );
    }
    const target = this.#deps.targets.resolve(input.targetKey);
    if (target === null) {
      return err(appError('forbidden', 'SQL target is not registered'));
    }

    const findings: LiveCheckFinding[] = [];
    let analysis: Analysis | null = null;
    try {
      const parsed = new Parser().astify(input.sql, PARSER_OPTIONS);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const [only, ...rest] = list;
      if (only !== undefined && rest.length === 0) {
        analysis = analyse(only as unknown as Record<string, unknown>);
      }
    } catch {
      analysis = null;
    }
    if (analysis === null) {
      return ok({
        mode: 'live',
        status: 'fail',
        layer: 'knowledge',
        findings: [
          {
            layer: 'knowledge',
            message: 'The query is not a single parseable select over named tables',
          },
        ],
      });
    }
    for (const join of analysis.joins) {
      if (!relationAccepted(join, input.acceptedRelations ?? [])) {
        findings.push({
          layer: 'knowledge',
          message: `Join ${join.left.table}.${join.left.column} = ${join.right.table}.${join.right.column} is not an accepted relation`,
        });
      }
    }
    for (const table of analysis.tables) {
      if (!SAFE_IDENTIFIER.test(table)) {
        return err(appError('validation_failed', 'Table names must be plain identifiers'));
      }
    }
    for (const reference of [...analysis.columns, ...analysis.filters]) {
      if (!SAFE_IDENTIFIER.test(reference.column)) {
        return err(appError('validation_failed', 'Column names must be plain identifiers'));
      }
    }

    const probe = async (condition: string): Promise<Result<boolean>> => {
      const ran = await this.#deps.executor.run(
        target,
        `SELECT 1 FROM information_schema.columns WHERE ${condition} LIMIT 1`,
        { maxRows: SQL_MAX_ROWS_DEFAULT },
      );
      return ran.ok ? ok(ran.value.rowCount > 0) : ran;
    };
    const missingTables = new Set<string>();
    for (const table of analysis.tables) {
      const found = await probe(`lower(table_name) = '${table}'`);
      if (!found.ok) {
        return found;
      }
      if (!found.value) {
        missingTables.add(table);
        findings.push({ layer: 'database', message: `Table ${table} does not exist` });
      }
    }
    for (const column of analysis.columns) {
      if (missingTables.has(column.table)) {
        continue;
      }
      const found = await probe(
        `lower(table_name) = '${column.table}' AND lower(column_name) = '${column.column}'`,
      );
      if (!found.ok) {
        return found;
      }
      if (!found.value) {
        findings.push({
          layer: 'database',
          message: `Column ${column.table}.${column.column} does not exist`,
        });
      }
    }
    for (const name of analysis.unqualifiedColumns) {
      if (!SAFE_IDENTIFIER.test(name)) {
        return err(appError('validation_failed', 'Column names must be plain identifiers'));
      }
      const present = analysis.tables.filter((table) => !missingTables.has(table));
      if (present.length === 0) {
        continue;
      }
      const found = await probe(
        `lower(table_name) IN (${present.map((table) => `'${table}'`).join(', ')}) AND lower(column_name) = '${name}'`,
      );
      if (!found.ok) {
        return found;
      }
      if (!found.value) {
        findings.push({ layer: 'database', message: `Column ${name} does not exist` });
      }
    }

    if (!findings.some((finding) => finding.layer === 'database')) {
      for (const filter of analysis.filters) {
        const sample = await this.#deps.executor.run(
          target,
          `SELECT 1 FROM "${filter.table}" WHERE "${filter.column}" = ${filter.literal} LIMIT 1`,
          { maxRows: SQL_MAX_ROWS_DEFAULT },
        );
        if (!sample.ok) {
          return sample;
        }
        if (sample.value.rowCount === 0) {
          findings.push({
            layer: 'database',
            message: `No row of ${filter.table} has the filter value used for ${filter.column}`,
          });
        }
      }
    }

    if (findings.length === 0) {
      return ok({ mode: 'live', status: 'pass', findings: [] });
    }
    const layer = findings.some((finding) => finding.layer === 'database')
      ? 'database'
      : 'knowledge';
    return ok({ mode: 'live', status: 'fail', layer, findings });
  }
}
