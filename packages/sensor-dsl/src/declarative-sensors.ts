// SPDX-License-Identifier: Apache-2.0
// Declarative sensor rules: compile-time validation and a deterministic runner over changed files.

import {
  appError,
  assertNever,
  canonicalJson,
  err,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import { getSchema, validate, validateById } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import sqlParserPkg from 'node-sql-parser';
import { Language, Parser, Query } from 'web-tree-sitter';

import { ste100OutputLint, type Ste100OutputKind } from './ste100-output-lint';

const { Parser: SqlParser } = sqlParserPkg;

export const SENSOR_DSLS = ['tree_sitter', 'sql_ast', 'diff_path', 'json_schema', 'ste100'] as const;
export type SensorDsl = (typeof SENSOR_DSLS)[number];

export const TREE_SITTER_LANGUAGES = [
  'typescript',
  'tsx',
  'javascript',
  'python',
  'java',
  'go',
] as const;
export type TreeSitterLanguage = (typeof TREE_SITTER_LANGUAGES)[number];

export const SQL_DIALECTS = ['postgresql', 'mysql', 'bigquery', 'trino'] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

export type SqlAstCheck =
  | { kind: 'forbid_select_star' }
  | { kind: 'require_partition_filter'; table: string; column: string }
  | { kind: 'forbid_cross_join' }
  | { kind: 'require_grain_columns'; table: string; columns: readonly string[] };

export type SensorRule =
  | { dsl: 'tree_sitter'; language: TreeSitterLanguage; query: string; message: string }
  | { dsl: 'sql_ast'; dialect: SqlDialect; check: SqlAstCheck; message: string }
  | {
      dsl: 'diff_path';
      pathGlob: string;
      forbidAddedLinePattern?: string;
      requireCompanionGlob?: string;
      message: string;
    }
  | { dsl: 'json_schema'; schemaId: string; pathGlob: string; message: string }
  | { dsl: 'ste100'; outputKind: Ste100OutputKind; message: string };

export interface CompiledSensor {
  readonly id: string;
  readonly version: number;
  readonly rules: readonly SensorRule[];
  readonly bundleSha256: string;
}

export interface ChangedFile {
  readonly path: string;
  readonly content: string;
  readonly addedLines: readonly { line: number; text: string }[];
}

export interface SensorHit {
  readonly sensorId: string;
  readonly ruleIndex: number;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

/** Runs a tree-sitter query against source text; `line` is one-based. */
export interface SyntaxQueryEngine {
  query(input: {
    language: string;
    source: string;
    query: string;
  }): Result<readonly { line: number; capture: string }[]>;
}

export const MAX_QUERY_BYTES = 4096;
export const MAX_REGEX_LENGTH = 256;
const MAX_GLOB_LENGTH = 256;
const ALLOWED_QUERY_PREDICATES: ReadonlySet<string> = new Set(['eq?', 'match?']);

const LANGUAGE_EXTENSIONS: Readonly<Record<TreeSitterLanguage, readonly string[]>> = {
  typescript: ['.ts', '.mts', '.cts'],
  tsx: ['.tsx'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py'],
  java: ['.java'],
  go: ['.go'],
};

const SQL_DATABASE_NAMES: Readonly<Record<SqlDialect, string>> = {
  postgresql: 'PostgresQL',
  mysql: 'MySQL',
  bigquery: 'BigQuery',
  trino: 'Trino',
};

const Message = Type.String({ minLength: 1, maxLength: 400 });
const Glob = Type.String({ minLength: 1, maxLength: MAX_GLOB_LENGTH });
const SqlAstCheckSchema = Type.Union([
  Type.Object({ kind: Type.Literal('forbid_select_star') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('require_partition_filter'),
      table: Type.String({ minLength: 1 }),
      column: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal('forbid_cross_join') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('require_grain_columns'),
      table: Type.String({ minLength: 1 }),
      columns: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
]);
const SensorRuleSchema = Type.Union([
  Type.Object(
    {
      dsl: Type.Literal('tree_sitter'),
      language: Type.Union(TREE_SITTER_LANGUAGES.map((value) => Type.Literal(value))),
      query: Type.String({ minLength: 1 }),
      message: Message,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      dsl: Type.Literal('sql_ast'),
      dialect: Type.Union(SQL_DIALECTS.map((value) => Type.Literal(value))),
      check: SqlAstCheckSchema,
      message: Message,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      dsl: Type.Literal('diff_path'),
      pathGlob: Glob,
      forbidAddedLinePattern: Type.Optional(Type.String({ minLength: 1 })),
      requireCompanionGlob: Type.Optional(Glob),
      message: Message,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      dsl: Type.Literal('json_schema'),
      schemaId: Type.String({ minLength: 1 }),
      pathGlob: Glob,
      message: Message,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      dsl: Type.Literal('ste100'),
      outputKind: Type.Union([
        Type.Literal('agent_turn'),
        Type.Literal('debate_turn'),
        Type.Literal('spec_section'),
        Type.Literal('notification'),
      ]),
      message: Message,
    },
    { additionalProperties: false },
  ),
]);

function ruleError(ruleIndex: number, reason: string): AppError {
  return appError('validation_failed', `Sensor rule ${ruleIndex} is invalid: ${reason}`, {
    ruleIndex,
    reason,
  });
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function isQuantifierAt(pattern: string, index: number): boolean {
  const char = pattern[index];
  if (char === '+' || char === '*') {
    return true;
  }
  return char === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(index));
}

function isRepeatingQuantifierAt(pattern: string, index: number): boolean {
  const char = pattern[index];
  if (char === '+' || char === '*') {
    return true;
  }
  if (char !== '{') {
    return false;
  }
  const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(index));
  if (match === null || match[2] === undefined) {
    return false;
  }
  return match[3] === '' || Number(match[3]) > 1;
}

/** Rejects patterns that can backtrack catastrophically: nested repetition and backreferences. */
export function checkRegexSafety(pattern: string): string | null {
  if (pattern.length === 0) {
    return 'regex is empty';
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return `regex is longer than ${MAX_REGEX_LENGTH} characters`;
  }
  if (/\\[1-9]|\\k</.test(pattern)) {
    return 'regex uses a backreference';
  }
  try {
    new RegExp(pattern);
  } catch {
    return 'regex does not compile';
  }
  const groupHasRepeat: boolean[] = [];
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (inClass) {
      if (char === ']') {
        inClass = false;
      }
      continue;
    }
    if (char === '[') {
      inClass = true;
    } else if (char === '(') {
      groupHasRepeat.push(false);
    } else if (char === ')') {
      const innerRepeats = groupHasRepeat.pop() ?? false;
      if (innerRepeats && isQuantifierAt(pattern, index + 1)) {
        return 'regex nests a repetition inside a repeated group';
      }
      if (innerRepeats && groupHasRepeat.length > 0) {
        groupHasRepeat[groupHasRepeat.length - 1] = true;
      }
    } else if (isRepeatingQuantifierAt(pattern, index) && groupHasRepeat.length > 0) {
      groupHasRepeat[groupHasRepeat.length - 1] = true;
    }
  }
  return null;
}

function checkGlob(glob: string): string | null {
  if (glob.startsWith('/') || glob.includes('\\') || /^[A-Za-z]:/.test(glob)) {
    return 'glob must be relative';
  }
  if (glob.split('/').includes('..')) {
    return 'glob must not contain a parent segment';
  }
  return null;
}

function checkTreeSitterQuery(query: string): string | null {
  if (utf8Length(query) > MAX_QUERY_BYTES) {
    return `query is longer than ${MAX_QUERY_BYTES} bytes`;
  }
  let depth = 0;
  let captures = 0;
  const matchPatterns: string[] = [];
  for (let index = 0; index < query.length; index += 1) {
    const char = query[index];
    if (char === '"') {
      let end = index + 1;
      while (end < query.length && query[end] !== '"') {
        end += query[end] === '\\' ? 2 : 1;
      }
      if (end >= query.length) {
        return 'query has an unterminated string';
      }
      index = end;
    } else if (char === ';') {
      while (index < query.length && query[index] !== '\n') {
        index += 1;
      }
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth < 0) {
        return 'query has unbalanced parentheses';
      }
    } else if (char === '@') {
      captures += 1;
    } else if (char === '#') {
      const name = /^#([A-Za-z0-9_.!?-]+)/.exec(query.slice(index))?.[1];
      if (name === undefined || !ALLOWED_QUERY_PREDICATES.has(name)) {
        return 'query uses a predicate other than #eq? and #match?';
      }
    }
  }
  if (depth !== 0) {
    return 'query has unbalanced parentheses';
  }
  if (captures === 0) {
    return 'query has no capture';
  }
  const matchPattern = /\(#match\?\s+@[\w.-]+\s+"((?:[^"\\]|\\.)*)"\s*\)/g;
  for (const found of query.matchAll(matchPattern)) {
    matchPatterns.push((found[1] ?? '').replace(/\\"/g, '"'));
  }
  for (const pattern of matchPatterns) {
    const problem = checkRegexSafety(pattern);
    if (problem !== null) {
      return problem;
    }
  }
  return null;
}

function checkRule(rule: SensorRule): string | null {
  switch (rule.dsl) {
    case 'tree_sitter':
      return checkTreeSitterQuery(rule.query);
    case 'sql_ast':
      return null;
    case 'diff_path': {
      const globProblem =
        checkGlob(rule.pathGlob) ??
        (rule.requireCompanionGlob === undefined ? null : checkGlob(rule.requireCompanionGlob));
      if (globProblem !== null) {
        return globProblem;
      }
      return rule.forbidAddedLinePattern === undefined
        ? null
        : checkRegexSafety(rule.forbidAddedLinePattern);
    }
    case 'json_schema': {
      const globProblem = checkGlob(rule.pathGlob);
      if (globProblem !== null) {
        return globProblem;
      }
      return getSchema(rule.schemaId).ok ? null : `unknown schema id ${rule.schemaId}`;
    }
    case 'ste100':
      return null;
    default:
      return assertNever(rule);
  }
}

/** Validates every rule and binds them to a content hash so writer and reviewer run identical sensors. */
export function compileSensor(input: {
  id: string;
  version: number;
  rules: readonly SensorRule[];
}): Result<CompiledSensor> {
  if (input.id.length === 0) {
    return err(appError('validation_failed', 'Sensor id must not be empty'));
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    return err(appError('validation_failed', 'Sensor version must be a positive integer'));
  }
  if (input.rules.length === 0) {
    return err(appError('validation_failed', 'Sensor needs at least one rule'));
  }
  for (const [ruleIndex, rule] of input.rules.entries()) {
    const shape = validate(SensorRuleSchema, rule);
    if (!shape.ok) {
      return err(ruleError(ruleIndex, shape.error.message));
    }
    const problem = checkRule(rule);
    if (problem !== null) {
      return err(ruleError(ruleIndex, problem));
    }
  }
  let bundleSha256: string;
  try {
    bundleSha256 = hashPayload(canonicalJson(input.rules));
  } catch {
    return err(appError('validation_failed', 'Sensor rules cannot be serialised'));
  }
  return ok(
    Object.freeze({
      id: input.id,
      version: input.version,
      rules: Object.freeze([...input.rules]),
      bundleSha256,
    }),
  );
}

const GLOB_CACHE = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
  const cached = GLOB_CACHE.get(glob);
  if (cached !== undefined) {
    return cached;
  }
  let source = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? '';
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          source += '(?:[^/]+/)*';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const compiled = new RegExp(`${source}$`);
  GLOB_CACHE.set(glob, compiled);
  return compiled;
}

/** Matches `*`, `**` and `?` globs against a relative path. */
export function matchesGlob(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

function hasExtension(path: string, extensions: readonly string[]): boolean {
  return extensions.some((extension) => path.endsWith(extension));
}

function lineOfNeedle(content: string, needle: string): number {
  const lowered = needle.toLowerCase();
  const lines = content.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.toLowerCase().includes(lowered)) {
      return index + 1;
    }
  }
  return 1;
}

type AstRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is AstRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectNodes(node: unknown, predicate: (record: AstRecord) => boolean): AstRecord[] {
  const found: AstRecord[] = [];
  const stack: unknown[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
    } else if (isRecord(current)) {
      if (predicate(current)) {
        found.push(current);
      }
      for (const value of Object.values(current)) {
        stack.push(value);
      }
    }
  }
  return found;
}

function columnName(ref: AstRecord): string | null {
  const column = ref['column'];
  if (typeof column === 'string') {
    return column;
  }
  if (isRecord(column)) {
    const expr = column['expr'];
    if (isRecord(expr) && typeof expr['value'] === 'string') {
      return expr['value'];
    }
  }
  return null;
}

function columnRefNames(node: unknown): Set<string> {
  const names = new Set<string>();
  for (const ref of collectNodes(node, (record) => record['type'] === 'column_ref')) {
    const name = columnName(ref);
    if (name !== null) {
      names.add(name.toLowerCase());
    }
  }
  return names;
}

function selectNodes(ast: unknown): AstRecord[] {
  return collectNodes(ast, (record) => record['type'] === 'select');
}

function fromEntries(select: AstRecord): AstRecord[] {
  const from = select['from'];
  return Array.isArray(from) ? from.filter(isRecord) : [];
}

function readsTable(select: AstRecord, table: string): boolean {
  const wanted = table.toLowerCase();
  return fromEntries(select).some((entry) => {
    const name = entry['table'];
    if (typeof name !== 'string') {
      return false;
    }
    const db = entry['db'];
    const qualified = typeof db === 'string' && db.length > 0 ? `${db}.${name}` : name;
    return name.toLowerCase() === wanted || qualified.toLowerCase() === wanted;
  });
}

function selectsStar(select: AstRecord): boolean {
  const columns = select['columns'];
  if (columns === '*') {
    return true;
  }
  if (!Array.isArray(columns)) {
    return false;
  }
  return columns.some((column) => {
    if (!isRecord(column)) {
      return false;
    }
    const expr = column['expr'];
    if (!isRecord(expr)) {
      return false;
    }
    if (expr['type'] === 'column_ref') {
      return columnName(expr) === '*';
    }
    return expr['type'] === 'default' && expr['value'] === '*';
  });
}

function projectedNames(select: AstRecord): Set<string> {
  const names = new Set<string>();
  const columns = select['columns'];
  if (!Array.isArray(columns)) {
    return names;
  }
  for (const column of columns) {
    if (!isRecord(column)) {
      continue;
    }
    const alias = column['as'];
    if (typeof alias === 'string') {
      names.add(alias.toLowerCase());
    }
    const expr = column['expr'];
    if (isRecord(expr) && expr['type'] === 'column_ref') {
      const name = columnName(expr);
      if (name !== null) {
        names.add(name.toLowerCase());
      }
    }
  }
  return names;
}

function hasCrossJoin(select: AstRecord): boolean {
  return fromEntries(select).some((entry, index) => {
    const join = entry['join'];
    if (typeof join === 'string') {
      return /cross/i.test(join);
    }
    return index > 0;
  });
}

function evaluateSqlCheck(
  check: SqlAstCheck,
  ast: unknown,
  content: string,
): readonly number[] {
  const lines: number[] = [];
  for (const select of selectNodes(ast)) {
    switch (check.kind) {
      case 'forbid_select_star':
        if (selectsStar(select)) {
          lines.push(lineOfNeedle(content, '*'));
        }
        break;
      case 'forbid_cross_join':
        if (hasCrossJoin(select)) {
          lines.push(lineOfNeedle(content, 'cross join'));
        }
        break;
      case 'require_partition_filter':
        if (
          readsTable(select, check.table) &&
          !columnRefNames(select['where']).has(check.column.toLowerCase())
        ) {
          lines.push(lineOfNeedle(content, check.table));
        }
        break;
      case 'require_grain_columns': {
        if (!readsTable(select, check.table) || selectsStar(select)) {
          break;
        }
        const covered = new Set([...projectedNames(select), ...columnRefNames(select['groupby'])]);
        if (check.columns.some((column) => !covered.has(column.toLowerCase()))) {
          lines.push(lineOfNeedle(content, check.table));
        }
        break;
      }
      default:
        return assertNever(check);
    }
  }
  return lines;
}

type RuleOutcome = { readonly line: number; readonly message: string };

function runSqlRule(
  rule: Extract<SensorRule, { dsl: 'sql_ast' }>,
  file: ChangedFile,
  parser: InstanceType<typeof SqlParser>,
): readonly RuleOutcome[] {
  if (!file.path.endsWith('.sql')) {
    return [];
  }
  let ast: unknown;
  try {
    ast = parser.astify(file.content, { database: SQL_DATABASE_NAMES[rule.dialect] });
  } catch {
    return [{ line: 1, message: 'sql_parse_failed' }];
  }
  return evaluateSqlCheck(rule.check, ast, file.content).map((line) => ({
    line,
    message: rule.message,
  }));
}

function runDiffPathRule(
  rule: Extract<SensorRule, { dsl: 'diff_path' }>,
  file: ChangedFile,
  files: readonly ChangedFile[],
): readonly RuleOutcome[] {
  if (!matchesGlob(rule.pathGlob, file.path)) {
    return [];
  }
  const outcomes: RuleOutcome[] = [];
  if (rule.forbidAddedLinePattern !== undefined) {
    const pattern = new RegExp(rule.forbidAddedLinePattern);
    for (const added of file.addedLines) {
      if (pattern.test(added.text)) {
        outcomes.push({ line: added.line, message: rule.message });
      }
    }
  }
  const companionGlob = rule.requireCompanionGlob;
  if (
    companionGlob !== undefined &&
    !files.some((other) => matchesGlob(companionGlob, other.path))
  ) {
    outcomes.push({ line: 1, message: rule.message });
  }
  return outcomes;
}

function runJsonSchemaRule(
  rule: Extract<SensorRule, { dsl: 'json_schema' }>,
  file: ChangedFile,
): readonly RuleOutcome[] {
  if (!matchesGlob(rule.pathGlob, file.path)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return [{ line: 1, message: 'json_parse_failed' }];
  }
  return validateById(rule.schemaId, parsed).ok ? [] : [{ line: 1, message: rule.message }];
}

function runSte100Rule(
  rule: Extract<SensorRule, { dsl: 'ste100' }>,
  file: ChangedFile,
): readonly RuleOutcome[] {
  if (!file.path.endsWith('.md')) {
    return [];
  }
  const result = ste100OutputLint({ text: file.content, outputKind: rule.outputKind });
  return result.passed ? [] : [{ line: 1, message: rule.message }];
}

function runTreeSitterRule(
  rule: Extract<SensorRule, { dsl: 'tree_sitter' }>,
  file: ChangedFile,
  engine: SyntaxQueryEngine,
): Result<readonly RuleOutcome[]> {
  if (!hasExtension(file.path, LANGUAGE_EXTENSIONS[rule.language])) {
    return ok([]);
  }
  const result = engine.query({
    language: rule.language,
    source: file.content,
    query: rule.query,
  });
  if (!result.ok) {
    return result;
  }
  return ok(result.value.map((hit) => ({ line: hit.line, message: rule.message })));
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function compareHits(left: SensorHit, right: SensorHit): number {
  return (
    compareStrings(left.path, right.path) ||
    left.line - right.line ||
    compareStrings(left.sensorId, right.sensorId) ||
    left.ruleIndex - right.ruleIndex
  );
}

/**
 * Runs compiled sensors over changed files. Hits are sorted by path, line, sensor id and rule
 * index. A check that cannot run returns an error instead of a partial list.
 */
export function runSensors(
  sensors: readonly CompiledSensor[],
  files: readonly ChangedFile[],
  deps: { syntax: SyntaxQueryEngine },
): Result<readonly SensorHit[]> {
  const sqlParser = new SqlParser();
  const hits: SensorHit[] = [];
  for (const sensor of sensors) {
    for (const [ruleIndex, rule] of sensor.rules.entries()) {
      for (const file of files) {
        let outcomes: readonly RuleOutcome[];
        switch (rule.dsl) {
          case 'tree_sitter': {
            const result = runTreeSitterRule(rule, file, deps.syntax);
            if (!result.ok) {
              return result;
            }
            outcomes = result.value;
            break;
          }
          case 'sql_ast':
            outcomes = runSqlRule(rule, file, sqlParser);
            break;
          case 'diff_path':
            outcomes = runDiffPathRule(rule, file, files);
            break;
          case 'json_schema':
            outcomes = runJsonSchemaRule(rule, file);
            break;
          case 'ste100':
            outcomes = runSte100Rule(rule, file);
            break;
          default:
            return assertNever(rule);
        }
        for (const outcome of outcomes) {
          hits.push({
            sensorId: sensor.id,
            ruleIndex,
            path: file.path,
            line: outcome.line,
            message: outcome.message,
          });
        }
      }
    }
  }
  hits.sort(compareHits);
  return ok(Object.freeze(hits));
}

/**
 * The single binding point to the tree-sitter runtime. Grammar bytes are supplied by the caller
 * so this package performs no file access.
 */
export async function createTreeSitterQueryEngine(
  languages: Readonly<Record<string, Uint8Array>>,
): Promise<Result<SyntaxQueryEngine>> {
  const loaded = new Map<string, Language>();
  try {
    await Parser.init();
    for (const [name, bytes] of Object.entries(languages)) {
      loaded.set(name, await Language.load(bytes));
    }
  } catch (cause) {
    return err(
      appError('unavailable', 'Tree-sitter runtime or grammar failed to load', undefined, cause),
    );
  }
  const parser = new Parser();
  const engine: SyntaxQueryEngine = {
    query(input) {
      const language = loaded.get(input.language);
      if (language === undefined) {
        return err(
          appError('unsupported', `No grammar loaded for ${input.language}`, {
            language: input.language,
          }),
        );
      }
      try {
        parser.setLanguage(language);
        const tree = parser.parse(input.source);
        if (tree === null) {
          return err(appError('external_failed', 'Tree-sitter produced no syntax tree'));
        }
        try {
          const query = new Query(language, input.query);
          try {
            const captures = query.captures(tree.rootNode);
            return ok(
              captures.map((capture) => ({
                line: capture.node.startPosition.row + 1,
                capture: capture.name,
              })),
            );
          } finally {
            query.delete();
          }
        } finally {
          tree.delete();
        }
      } catch (cause) {
        return err(
          appError('validation_failed', 'Tree-sitter query failed', undefined, cause),
        );
      }
    },
  };
  return ok(engine);
}
