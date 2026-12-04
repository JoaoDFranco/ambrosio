// SPDX-License-Identifier: Apache-2.0
// Read-only generated SQL guard for allowlisted execution targets.

import { appError, hashPayload, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import sqlParserPkg from 'node-sql-parser';

const { Parser } = sqlParserPkg;

const PARSER_OPTIONS = { database: 'PostgresQL' } as const;

/** Row cap applied when a target does not declare its own maxRows. */
export const DEFAULT_SQL_MAX_ROWS = 1000;

/** Function names rejected anywhere in the statement tree (case-insensitive). */
export const DENIED_FUNCTIONS: ReadonlySet<string> = new Set([
  'pg_sleep',
  'pg_sleep_for',
  'pg_sleep_until',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_ls_waldir',
  'pg_ls_logdir',
  'pg_ls_tmpdir',
  'pg_stat_file',
  'lo_import',
  'lo_export',
  'lo_get',
  'lo_put',
  'lo_from_bytea',
  'dblink',
  'dblink_exec',
  'dblink_connect',
  'dblink_send_query',
  'set_config',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_advisory_lock',
  'pg_advisory_lock_shared',
  'pg_advisory_xact_lock',
  'pg_advisory_xact_lock_shared',
  'pg_try_advisory_lock',
  'pg_try_advisory_lock_shared',
  'pg_try_advisory_xact_lock',
  'pg_try_advisory_xact_lock_shared',
  'nextval',
  'setval',
  'query_to_xml',
  'query_to_xml_and_xmlschema',
  'query_to_xmlschema',
  'table_to_xml',
  'table_to_xmlschema',
  'table_to_xml_and_xmlschema',
  'cursor_to_xml',
  'cursor_to_xmlschema',
  'schema_to_xml',
  'schema_to_xmlschema',
  'schema_to_xml_and_xmlschema',
  'database_to_xml',
  'database_to_xmlschema',
  'database_to_xml_and_xmlschema',
  'ts_stat',
  'ts_rewrite',
  'dblink_open',
  'dblink_fetch',
  'dblink_close',
  'dblink_get_result',
  'dblink_get_connections',
  'dblink_disconnect',
  'dblink_cancel_query',
  'dblink_error_message',
  'dblink_is_busy',
  'pg_notify',
  'pg_logical_emit_message',
  'pg_switch_wal',
  'pg_create_restore_point',
  'pg_rotate_logfile',
  'pg_stat_reset',
  'pg_stat_reset_shared',
  'pg_stat_reset_single_table_counters',
  'pg_stat_reset_single_function_counters',
  'lo_create',
  'lo_unlink',
  'lo_open',
  'loread',
  'current_setting',
  'pg_show_all_settings',
  'pg_stat_get_activity',
]);

export type SqlTargetKind = 'ambrosio' | 'non_production' | 'aggregated';

export interface SqlTarget {
  readonly key: string;
  readonly kind: SqlTargetKind;
  readonly allowedTables: readonly string[];
  readonly maxRows?: number;
  readonly approved: boolean;
  readonly holdsCustomerData: boolean;
}

export interface SqlGuardOptions {
  readonly maxRows?: number;
}

export type SqlRejectReason =
  | 'parse_error'
  | 'multiple_statements'
  | 'empty'
  | 'not_select'
  | 'denied_function'
  | 'table_not_allowlisted'
  | 'target_not_allowed'
  | 'missing_limit'
  | 'limit_exceeded'
  | 'limit_invalid';

export interface SqlValidation {
  readonly statementType: 'select';
  readonly tables: readonly string[];
  readonly limit: number;
  readonly target: string;
  readonly sqlHash: string;
}

type JsonRecord = Readonly<Record<string, unknown>>;

const parser = new Parser();

const TARGET_KINDS: ReadonlySet<string> = new Set(['ambrosio', 'non_production', 'aggregated']);

const ALLOWLISTED_TABLE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

const NON_SELECT_PREFIX =
  /^\s*(insert|update|delete|merge|replace|create|alter|drop|truncate|grant|revoke|copy|set|call|do|lock|vacuum|explain)\b/i;

const LOCKING_CLAUSE = /\bfor\s+(no\s+key\s+update|key\s+share|update|share)\b/i;

function validationFailure(
  reason: SqlRejectReason,
  details: JsonRecord,
  cause?: unknown,
): AppError {
  return appError('validation_failed', 'SQL validation failed', { reason, ...details }, cause);
}

function forbiddenFailure(reason: SqlRejectReason, details: JsonRecord): AppError {
  return appError('forbidden', 'SQL target or table not permitted', { reason, ...details });
}

function stripLiteralsAndComments(sql: string): string {
  let out = '';
  let index = 0;
  while (index < sql.length) {
    const ch = sql[index];
    if (ch === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      out += "''";
      continue;
    }
    if (ch === '"') {
      index += 1;
      while (index < sql.length && sql[index] !== '"') {
        index += 1;
      }
      index += 1;
      out += '""';
      continue;
    }
    if (ch === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') {
        index += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[index + 1] === '*') {
      index += 2;
      while (index < sql.length - 1 && !(sql[index] === '*' && sql[index + 1] === '/')) {
        index += 1;
      }
      index += 2;
      out += ' ';
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function sqlHasLockingClause(sql: string): boolean {
  return LOCKING_CLAUSE.test(stripLiteralsAndComments(sql));
}

function sqlHasDoubledQuoteInQuotedIdentifier(sql: string): boolean {
  let index = 0;
  while (index < sql.length) {
    const ch = sql[index];
    if (ch === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === '"') {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          return true;
        }
        if (sql[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && sql[index + 1] === '*') {
      index += 2;
      while (index < sql.length - 1 && !(sql[index] === '*' && sql[index + 1] === '/')) {
        index += 1;
      }
      index += 2;
      continue;
    }
    index += 1;
  }
  return false;
}

function isFinitePositiveInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function normaliseAllowlistedTable(entry: string): string | undefined {
  const trimmed = entry.trim().toLowerCase();
  if (!ALLOWLISTED_TABLE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function relationRefFromNode(
  node: JsonRecord,
): { db: unknown; table: string; catalogQualified: boolean } | undefined {
  if (node['type'] === 'column_ref') {
    return undefined;
  }
  const table = node['table'];
  if (typeof table !== 'string' || table.length === 0) {
    return undefined;
  }
  if (!('db' in node)) {
    return undefined;
  }
  const schemaField = node['schema'];
  const catalogQualified = typeof schemaField === 'string' && schemaField.length > 0;
  return { db: node['db'], table, catalogQualified };
}

function normaliseTableRef(
  db: unknown,
  table: string,
):
  | { ok: true; name: string }
  | { ok: false; reason: 'catalog_qualified' | 'non_lower_identifiers' } {
  if (table !== table.toLowerCase()) {
    return { ok: false, reason: 'non_lower_identifiers' };
  }
  const schemaRaw = typeof db === 'string' && db.length > 0 ? db : 'public';
  if (schemaRaw !== schemaRaw.toLowerCase()) {
    return { ok: false, reason: 'non_lower_identifiers' };
  }
  return { ok: true, name: `${schemaRaw}.${table}` };
}

function functionNameFromNode(node: JsonRecord): string | undefined {
  const nameField = node['name'];
  if (nameField === null || typeof nameField !== 'object') {
    return undefined;
  }
  const parts = (nameField as JsonRecord)['name'];
  if (!Array.isArray(parts)) {
    return undefined;
  }
  const segments: string[] = [];
  for (const part of parts) {
    if (part !== null && typeof part === 'object') {
      const value = (part as JsonRecord)['value'];
      if (typeof value === 'string') {
        segments.push(value);
      }
    }
  }
  if (segments.length === 0) {
    return undefined;
  }
  return segments[segments.length - 1]?.toLowerCase();
}

function collectDeniedFunction(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') {
    return undefined;
  }
  const record = node as JsonRecord;
  if (record['type'] === 'function') {
    const name = functionNameFromNode(record);
    if (name !== undefined && DENIED_FUNCTIONS.has(name)) {
      return name;
    }
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const hit = collectDeniedFunction(entry);
        if (hit !== undefined) {
          return hit;
        }
      }
    } else if (value !== null && typeof value === 'object') {
      const hit = collectDeniedFunction(value);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return undefined;
}

function cteEntries(withClause: unknown): JsonRecord[] {
  if (!Array.isArray(withClause)) {
    return [];
  }
  const entries: JsonRecord[] = [];
  for (const entry of withClause) {
    if (entry !== null && typeof entry === 'object') {
      entries.push(entry as JsonRecord);
    }
  }
  return entries;
}

function cteNameOf(entry: JsonRecord): string | undefined {
  const nameNode = entry['name'];
  if (nameNode === null || typeof nameNode !== 'object') {
    return undefined;
  }
  const value = (nameNode as JsonRecord)['value'];
  return typeof value === 'string' ? value.toLowerCase() : undefined;
}

function isUnqualifiedSchema(db: unknown): boolean {
  return db === null || db === undefined || (typeof db === 'string' && db.length === 0);
}

function addRelationRef(
  ref: { db: unknown; table: string; catalogQualified: boolean },
  cteNames: ReadonlySet<string>,
  tables: Set<string>,
  invalidTables: Set<string>,
): void {
  if (ref.catalogQualified) {
    invalidTables.add('catalog_qualified');
    return;
  }
  const schemaIsEmpty = isUnqualifiedSchema(ref.db);
  if (schemaIsEmpty && cteNames.has(ref.table.toLowerCase())) {
    return;
  }
  const normalised = normaliseTableRef(ref.db, ref.table);
  if (!normalised.ok) {
    invalidTables.add(normalised.reason);
    return;
  }
  tables.add(normalised.name);
}

function walkForTables(
  node: unknown,
  cteNames: ReadonlySet<string>,
  tables: Set<string>,
  invalidTables: Set<string>,
): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  const record = node as JsonRecord;
  if (record['type'] === 'select') {
    collectTablesFromSelectTree(record, cteNames, tables, invalidTables);
    return;
  }
  const relation = relationRefFromNode(record);
  if (relation !== undefined) {
    addRelationRef(relation, cteNames, tables, invalidTables);
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        walkForTables(entry, cteNames, tables, invalidTables);
      }
    } else if (value !== null && typeof value === 'object') {
      walkForTables(value, cteNames, tables, invalidTables);
    }
  }
}

function compoundHeadCteNames(head: JsonRecord): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of cteEntries(head['with'])) {
    const name = cteNameOf(entry);
    if (name !== undefined) {
      names.add(name);
    }
  }
  return names;
}

function collectTablesFromSelectTree(
  selectNode: JsonRecord,
  outerCteNames: ReadonlySet<string>,
  tables: Set<string>,
  invalidTables: Set<string>,
): void {
  const headWithCtes = compoundHeadCteNames(selectNode);
  let segment: JsonRecord | undefined = selectNode;
  while (segment !== undefined) {
    // Without RECURSIVE, a CTE body sees only the outer scope and earlier siblings; an
    // unqualified name matching its own or a later sibling's name resolves to a real table.
    const localCte = new Set(outerCteNames);
    if (segment !== selectNode) {
      for (const name of headWithCtes) {
        localCte.add(name);
      }
    }
    const entries = cteEntries(segment['with']);
    if (entries.some((entry) => entry['recursive'] === true)) {
      for (const entry of entries) {
        const name = cteNameOf(entry);
        if (name !== undefined) {
          localCte.add(name);
        }
      }
    }
    for (const entry of entries) {
      const stmt = entry['stmt'];
      if (stmt !== null && typeof stmt === 'object') {
        const stmtRecord = stmt as JsonRecord;
        const bodyScope: ReadonlySet<string> = new Set(localCte);
        if (stmtRecord['type'] === 'select') {
          collectTablesFromSelectTree(stmtRecord, bodyScope, tables, invalidTables);
        }
      }
      const name = cteNameOf(entry);
      if (name !== undefined) {
        localCte.add(name);
      }
    }

    for (const [key, value] of Object.entries(segment)) {
      if (key === 'with' || key === '_next') {
        continue;
      }
      walkForTables(value, localCte, tables, invalidTables);
    }

    const next = segment['_next'];
    if (next !== null && typeof next === 'object') {
      segment = next as JsonRecord;
    } else {
      segment = undefined;
    }
  }
}

function selectChain(selectNode: JsonRecord): JsonRecord[] {
  const chain: JsonRecord[] = [selectNode];
  let current: JsonRecord | undefined = selectNode;
  while (current['_next'] !== null && typeof current['_next'] === 'object') {
    const next = current['_next'] as JsonRecord;
    chain.push(next);
    current = next;
  }
  return chain;
}

function limitFromLimitNode(limitNode: unknown): number | 'missing' | 'invalid' {
  if (limitNode === null || typeof limitNode !== 'object') {
    return 'missing';
  }
  const record = limitNode as JsonRecord;
  const values = record['value'];
  if (!Array.isArray(values) || values.length === 0) {
    return 'missing';
  }
  const separator = record['seperator'];
  let limitEntry: unknown;
  if (separator === 'offset') {
    if (values.length < 2) {
      return 'invalid';
    }
    limitEntry = values[0];
  } else {
    limitEntry = values[0];
  }
  if (limitEntry === null || typeof limitEntry !== 'object') {
    return 'invalid';
  }
  const limitRecord = limitEntry as JsonRecord;
  if (limitRecord['type'] === 'origin' && limitRecord['value'] === 'all') {
    return 'invalid';
  }
  if (limitRecord['type'] !== 'number' || typeof limitRecord['value'] !== 'number') {
    return 'invalid';
  }
  const numeric = limitRecord['value'];
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return 'invalid';
  }
  return numeric;
}

function isOffsetBeforeLimitPattern(head: JsonRecord): boolean {
  const limitNode = head['limit'];
  if (limitNode === null || typeof limitNode !== 'object') {
    return false;
  }
  const record = limitNode as JsonRecord;
  if (record['seperator'] !== 'offset') {
    return false;
  }
  const values = record['value'];
  if (!Array.isArray(values) || values.length !== 1) {
    return false;
  }
  return limitFromLimitNode(head['_limit']) !== 'missing';
}

function outerLimitFromChain(chain: JsonRecord[]): number | 'missing' | 'invalid' {
  const head = chain[0];
  if (head !== undefined && isOffsetBeforeLimitPattern(head)) {
    return 'invalid';
  }
  if (head !== undefined) {
    const fromUnderscore = limitFromLimitNode(head['_limit']);
    if (fromUnderscore !== 'missing') {
      return fromUnderscore;
    }
  }
  const tail = chain[chain.length - 1];
  if (tail === undefined) {
    return 'missing';
  }
  if (chain.length > 1 && tail['parentheses_symbol'] === true) {
    return 'missing';
  }
  return limitFromLimitNode(tail['limit']);
}

function hasSelectInto(selectNode: JsonRecord): boolean {
  const into = selectNode['into'];
  if (into === null || typeof into !== 'object') {
    return false;
  }
  const intoRecord = into as JsonRecord;
  if (intoRecord['type'] === 'into') {
    return true;
  }
  return intoRecord['position'] !== null && intoRecord['position'] !== undefined;
}

function selectHasLocking(selectNode: JsonRecord): boolean {
  const locking = selectNode['locking'];
  if (locking === null || locking === undefined) {
    return false;
  }
  if (typeof locking === 'string' && locking.length > 0) {
    return true;
  }
  if (Array.isArray(locking) && locking.length > 0) {
    return true;
  }
  if (typeof locking === 'object') {
    return true;
  }
  return false;
}

function validateWithStatements(withClause: unknown): boolean {
  if (!Array.isArray(withClause)) {
    return true;
  }
  for (const entry of withClause) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const stmt = (entry as JsonRecord)['stmt'];
    if (stmt === null || typeof stmt !== 'object') {
      continue;
    }
    const stmtRecord = stmt as JsonRecord;
    if (stmtRecord['type'] !== 'select') {
      return false;
    }
  }
  return true;
}

function subtreeHasSelectPolicyViolation(node: unknown): boolean {
  if (node === null || typeof node !== 'object') {
    return false;
  }
  const record = node as JsonRecord;
  if (record['type'] === 'select') {
    return selectTreeHasSelectPolicyViolation(record);
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (subtreeHasSelectPolicyViolation(entry)) {
          return true;
        }
      }
    } else if (value !== null && typeof value === 'object') {
      if (subtreeHasSelectPolicyViolation(value)) {
        return true;
      }
    }
  }
  return false;
}

function selectTreeHasSelectPolicyViolation(selectNode: JsonRecord): boolean {
  let segment: JsonRecord | undefined = selectNode;
  while (segment !== undefined) {
    if (hasSelectInto(segment)) {
      return true;
    }
    if (!validateWithStatements(segment['with'])) {
      return true;
    }
    const entries = cteEntries(segment['with']);
    for (const entry of entries) {
      const stmt = entry['stmt'];
      if (stmt !== null && typeof stmt === 'object') {
        const stmtRecord = stmt as JsonRecord;
        if (stmtRecord['type'] === 'select') {
          if (selectTreeHasSelectPolicyViolation(stmtRecord)) {
            return true;
          }
        }
      }
    }
    for (const [key, value] of Object.entries(segment)) {
      if (key === 'with' || key === '_next') {
        continue;
      }
      if (subtreeHasSelectPolicyViolation(value)) {
        return true;
      }
    }
    const next = segment['_next'];
    if (next !== null && typeof next === 'object') {
      segment = next as JsonRecord;
    } else {
      segment = undefined;
    }
  }
  return false;
}

function validateTarget(target: SqlTarget): AppError | undefined {
  if (!TARGET_KINDS.has(target.kind)) {
    return forbiddenFailure('target_not_allowed', { kind: target.kind });
  }
  if (target.allowedTables.length === 0) {
    return forbiddenFailure('target_not_allowed', { field: 'allowedTables' });
  }
  for (const entry of target.allowedTables) {
    if (normaliseAllowlistedTable(entry) === undefined) {
      return forbiddenFailure('target_not_allowed', { field: 'allowedTables' });
    }
  }
  if (target.maxRows !== undefined && !isFinitePositiveInteger(target.maxRows)) {
    return forbiddenFailure('target_not_allowed', { field: 'maxRows' });
  }
  if (target.holdsCustomerData) {
    return forbiddenFailure('target_not_allowed', { field: 'holdsCustomerData' });
  }
  if (target.kind === 'aggregated' && !target.approved) {
    return forbiddenFailure('target_not_allowed', { field: 'approved' });
  }
  if (target.kind === 'non_production' && !target.approved) {
    return forbiddenFailure('target_not_allowed', { field: 'approved' });
  }
  return undefined;
}

function allowedTableSet(target: SqlTarget): ReadonlySet<string> {
  const names: string[] = [];
  for (const entry of target.allowedTables) {
    const normalised = normaliseAllowlistedTable(entry);
    if (normalised !== undefined) {
      names.push(normalised);
    }
  }
  return new Set(names);
}

function effectiveMaxRows(
  target: SqlTarget,
  options: SqlGuardOptions | undefined,
): number | 'invalid' {
  const optionCap = options?.maxRows;
  if (optionCap !== undefined && !isFinitePositiveInteger(optionCap)) {
    return 'invalid';
  }
  const targetCap = target.maxRows ?? DEFAULT_SQL_MAX_ROWS;
  return optionCap === undefined ? targetCap : Math.min(targetCap, optionCap);
}

export function validateGeneratedSql(
  sql: string,
  target: SqlTarget,
  options?: SqlGuardOptions,
): Result<SqlValidation> {
  const targetError = validateTarget(target);
  if (targetError !== undefined) {
    return err(targetError);
  }

  const maxRowsCap = effectiveMaxRows(target, options);
  if (maxRowsCap === 'invalid') {
    return err(validationFailure('limit_invalid', {}));
  }

  if (sql.trim().length === 0) {
    return err(validationFailure('empty', {}));
  }

  if (NON_SELECT_PREFIX.test(sql)) {
    return err(validationFailure('not_select', {}));
  }

  // The parser treats backslash as a string escape while PostgreSQL with standard conforming
  // strings does not, so a backslash could hide real SQL inside an apparent literal.
  if (sql.includes('\\')) {
    return err(validationFailure('parse_error', { character: 'backslash' }));
  }

  if (sqlHasDoubledQuoteInQuotedIdentifier(sql)) {
    return err(validationFailure('parse_error', { character: 'doubled_quote_in_identifier' }));
  }

  let astList: unknown;
  try {
    astList = parser.astify(sql, PARSER_OPTIONS);
  } catch (cause) {
    if (sqlHasLockingClause(sql)) {
      return err(validationFailure('not_select', { clause: 'locking' }));
    }
    return err(validationFailure('parse_error', {}, cause));
  }

  const statements: unknown[] = Array.isArray(astList) ? astList : [astList];
  if (statements.length !== 1) {
    return err(validationFailure('multiple_statements', { count: statements.length }));
  }

  const statement: unknown = statements[0];
  if (statement === null || typeof statement !== 'object') {
    return err(validationFailure('parse_error', {}));
  }
  const root = statement as JsonRecord;
  if (root['type'] !== 'select') {
    return err(validationFailure('not_select', { statementType: root['type'] }));
  }

  if (sqlHasLockingClause(sql)) {
    return err(validationFailure('not_select', { clause: 'locking' }));
  }

  try {
    if (selectTreeHasSelectPolicyViolation(root)) {
      return err(validationFailure('not_select', { clause: 'with' }));
    }

    const denied = collectDeniedFunction(root);
    if (denied !== undefined) {
      return err(validationFailure('denied_function', { function: denied }));
    }

    const chain = selectChain(root);
    for (const segment of chain) {
      if (segment['type'] !== 'select') {
        return err(validationFailure('not_select', { statementType: segment['type'] }));
      }
      if (selectHasLocking(segment)) {
        return err(validationFailure('not_select', { clause: 'locking' }));
      }
    }

    const tables = new Set<string>();
    const invalidTables = new Set<string>();
    collectTablesFromSelectTree(root, new Set(), tables, invalidTables);

    if (invalidTables.size > 0) {
      const listed = [...invalidTables].sort();
      return err(forbiddenFailure('table_not_allowlisted', { tables: listed }));
    }

    const allowlist = allowedTableSet(target);
    const forbiddenTables: string[] = [];
    for (const table of tables) {
      if (!allowlist.has(table)) {
        forbiddenTables.push(table);
      }
    }
    if (forbiddenTables.length > 0) {
      forbiddenTables.sort();
      return err(
        forbiddenFailure('table_not_allowlisted', {
          tables: forbiddenTables,
        }),
      );
    }

    const limitValue = outerLimitFromChain(chain);
    if (limitValue === 'missing') {
      return err(validationFailure('missing_limit', {}));
    }
    if (limitValue === 'invalid') {
      return err(validationFailure('limit_invalid', {}));
    }

    if (limitValue > maxRowsCap) {
      return err(validationFailure('limit_exceeded', { limit: limitValue, maxRows: maxRowsCap }));
    }

    const sortedTables = [...tables].sort();
    return ok({
      statementType: 'select',
      tables: sortedTables,
      limit: limitValue,
      target: target.key,
      sqlHash: hashPayload(sql),
    });
  } catch (cause) {
    return err(validationFailure('parse_error', {}, cause));
  }
}
