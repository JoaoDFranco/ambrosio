// SPDX-License-Identifier: Apache-2.0
// Schema-qualification lint: every table named by adapter SQL and by migrations from the schema
// split onward must be written as schema.name, so a query never depends on the search path.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const FIRST_CHECKED_MIGRATION = 10;
const ADAPTER_SOURCE_DIR = 'packages/adapters/src';
const MIGRATION_DIR = 'db/migrations';
const SKIP_DIRS = new Set(['node_modules', 'dist']);

/** Stands in for a `${…}` expression inside a SQL template; never reported as a table. */
const INTERPOLATION = '__interp__';

const KYSELY_TABLE_METHODS =
  'selectFrom|insertInto|updateTable|deleteFrom|replaceInto|mergeInto|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin';

const TABLE_KEYWORDS = /(?<![\w$.])(FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES)(?![\w$])/gi;
const TRIGGER_EVENT_CLAUSE =
  /(?<![\w$.])(?:AFTER|BEFORE|INSTEAD\s+OF)\s+(?:INSERT|UPDATE|DELETE|TRUNCATE)(?![\w$])[\w\s,$]*?(?<![\w$])ON(?![\w$])/gi;
const ROW_LOCK_CLAUSE =
  /(?<![\w$.])FOR\s+(?:NO\s+KEY\s+)?UPDATE(?![\w$])(?:\s+OF\s+[A-Za-z_][\w$.]*(?:\s*,\s*[A-Za-z_][\w$.]*)*)?(?:\s+(?:SKIP\s+LOCKED|NOWAIT)(?![\w$]))*/gi;
const CONFLICT_UPDATE = /(?<![\w$.])DO\s+UPDATE(?![\w$])/gi;
const REFERENTIAL_ACTION =
  /(?<![\w$.])ON\s+(?:UPDATE|DELETE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)(?![\w$])/gi;
const DISTINCT_FROM = /(?<![\w$.])IS\s+(?:NOT\s+)?DISTINCT\s+FROM(?![\w$])/gi;
const FROM_CURRENT = /(?<![\w$.])FROM\s+CURRENT(?![\w$])/gi;
const FROM_INSIDE_CALL = /(?<![\w$.])(?:EXTRACT|SUBSTRING|TRIM|OVERLAY)\s*\(/gi;
const CTE_NAME =
  /(?:(?<![\w$.])WITH\s+(?:RECURSIVE\s+)?|,\s*)([A-Za-z_][\w$]*)\s*(?:\([^()]*\)\s*)?AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/gi;
const INDEX_OPERAND =
  /(?<![\w$.])CREATE\s+(?:UNIQUE\s+)?INDEX(?![\w$])[^;]*?(?<![\w$])ON(?![\w$])/gi;
const TRIGGER_OPERAND =
  /(?<![\w$.])CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+[A-Za-z_][\w$]*\s+ON(?![\w$])/gi;
const POLICY_OPERAND = /(?<![\w$.])CREATE\s+POLICY\s+[A-Za-z_][\w$]*\s+ON(?![\w$])/gi;
const PRIVILEGE_STATEMENT =
  /(?:^|(?<![\w$.])(?:BEGIN|THEN|ELSE|LOOP)(?![\w$]))\s*(GRANT|REVOKE|ALTER\s+DEFAULT\s+PRIVILEGES)(?![\w$])/i;

const NON_TABLE_GRANT_TARGETS = new Set([
  'SCHEMA',
  'FUNCTION',
  'PROCEDURE',
  'ROUTINE',
  'SEQUENCE',
  'DATABASE',
  'DOMAIN',
  'TYPE',
  'LANGUAGE',
  'TABLESPACE',
  'FOREIGN',
  'LARGE',
  'PARAMETER',
  'ALL',
  'TABLES',
  'SEQUENCES',
  'FUNCTIONS',
  'PROCEDURES',
  'ROUTINES',
]);

const RESERVED_RELATIONS = new Set(['new', 'old', 'excluded', INTERPOLATION]);

function blankOf(text) {
  return text.replace(/[^\r\n]/g, ' ');
}

function isIdentifierChar(character) {
  return character !== undefined && /[\w$]/.test(character);
}

/**
 * Replaces comments, quoted literals and dollar-quote delimiters with spaces and quoted
 * identifiers with a plain placeholder word. Length and line breaks are preserved so offsets map
 * back to the original text. Text between dollar-quote delimiters is kept: function bodies are
 * scanned like any other statement.
 */
export function stripSqlNoise(sql) {
  const out = [];
  const length = sql.length;
  let index = 0;
  const pushBlank = (character) =>
    out.push(character === '\n' || character === '\r' ? character : ' ');
  while (index < length) {
    const character = sql[index];
    const next = sql[index + 1];
    if (character === '-' && next === '-') {
      while (index < length && sql[index] !== '\n') {
        out.push(' ');
        index += 1;
      }
      continue;
    }
    if (character === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      index += 2;
      while (index < length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          out.push(' ', ' ');
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          out.push(' ', ' ');
          index += 2;
        } else {
          pushBlank(sql[index]);
          index += 1;
        }
      }
      continue;
    }
    if (character === "'") {
      const escapes = index > 0 && /[eE]/.test(sql[index - 1]) && !isIdentifierChar(sql[index - 2]);
      if (escapes) out[out.length - 1] = ' ';
      out.push(' ');
      index += 1;
      while (index < length) {
        if (escapes && sql[index] === '\\') {
          out.push(' ');
          pushBlank(sql[index + 1] ?? ' ');
          index += 2;
        } else if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            out.push(' ', ' ');
            index += 2;
          } else {
            out.push(' ');
            index += 1;
            break;
          }
        } else {
          pushBlank(sql[index]);
          index += 1;
        }
      }
      continue;
    }
    if (character === '"') {
      out.push('Q');
      index += 1;
      while (index < length) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            out.push('Q', 'Q');
            index += 2;
          } else {
            out.push('Q');
            index += 1;
            break;
          }
        } else {
          out.push(sql[index] === '\n' || sql[index] === '\r' ? sql[index] : 'Q');
          index += 1;
        }
      }
      continue;
    }
    if (character === '$' && !isIdentifierChar(sql[index - 1])) {
      const delimiter = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index, index + 64));
      if (delimiter !== null) {
        for (let step = 0; step < delimiter[0].length; step += 1) out.push(' ');
        index += delimiter[0].length;
        continue;
      }
    }
    out.push(character);
    index += 1;
  }
  return out.join('');
}

function lineOf(text, offset) {
  let line = 1;
  for (let position = 0; position < offset && position < text.length; position += 1) {
    if (text[position] === '\n') line += 1;
  }
  return line;
}

function skipSpace(text, from) {
  let position = from;
  while (position < text.length && /\s/.test(text[position])) position += 1;
  return position;
}

function matchAt(regex, text, position) {
  const sticky = new RegExp(regex.source, regex.flags.replace('g', '') + 'y');
  sticky.lastIndex = position;
  return sticky.exec(text);
}

const ONLY_WORD = /ONLY(?![\w$])/i;
const IF_EXISTS = /IF\s+(?:NOT\s+)?EXISTS(?![\w$])/i;
const LATERAL_WORD = /LATERAL(?![\w$])/i;
const QUALIFIED_NAME = /[A-Za-z_][\w$]*(?:\s*\.\s*[A-Za-z_][\w$]*)*/i;

/**
 * Reads the relation named after a keyword. Returns null when the keyword is not followed by a
 * relation name (a subquery, a column list or a lateral call).
 */
function readRelation(text, from, { allowFunction }) {
  let position = skipSpace(text, from);
  for (;;) {
    const modifier = matchAt(ONLY_WORD, text, position) ?? matchAt(IF_EXISTS, text, position);
    if (modifier === null) break;
    position = skipSpace(text, position + modifier[0].length);
  }
  if (text[position] === '(' || matchAt(LATERAL_WORD, text, position) !== null) return null;
  const name = matchAt(QUALIFIED_NAME, text, position);
  if (name === null) return null;
  const afterName = skipSpace(text, position + name[0].length);
  return {
    start: position,
    raw: name[0],
    compact: name[0].replace(/\s+/g, ''),
    isCall: allowFunction && text[afterName] === '(',
  };
}

function isExemptRelation(compact, ctes) {
  const lower = compact.toLowerCase();
  return (
    compact.includes('.') ||
    ctes.has(lower) ||
    RESERVED_RELATIONS.has(lower) ||
    lower.startsWith('pg_') ||
    lower === 'information_schema'
  );
}

function maskParenthesised(text) {
  const out = [];
  let depth = 0;
  for (const character of text) {
    if (character === '(') {
      depth += 1;
      out.push(' ');
    } else if (character === ')') {
      depth = Math.max(0, depth - 1);
      out.push(' ');
    } else {
      out.push(depth > 0 && character !== '\n' && character !== '\r' ? ' ' : character);
    }
  }
  return out.join('');
}

/** Unqualified table names in the table list of one GRANT or REVOKE statement. */
function grantTableFindings(statement, statementOffset) {
  const flat = maskParenthesised(statement);
  const on = /(?<![\w$.])ON(?![\w$])/i.exec(flat);
  if (on === null) return [];
  let listStart = skipSpace(flat, on.index + on[0].length);
  const target = /^[A-Za-z_]+/.exec(flat.slice(listStart));
  if (target === null) return [];
  const word = target[0].toUpperCase();
  if (NON_TABLE_GRANT_TARGETS.has(word)) return [];
  if (word === 'TABLE') listStart = skipSpace(flat, listStart + word.length);
  const terminator = /(?<![\w$.])(?:TO|FROM)(?![\w$])/i.exec(flat.slice(listStart));
  const listEnd = terminator === null ? flat.length : listStart + terminator.index;
  const findings = [];
  let itemStart = listStart;
  for (const item of flat.slice(listStart, listEnd).split(',')) {
    const name = matchAt(QUALIFIED_NAME, item, skipSpace(item, 0));
    if (name !== null && !name[0].includes('.')) {
      findings.push({
        offset: statementOffset + itemStart + item.indexOf(name[0]),
        length: name[0].length,
      });
    }
    itemStart += item.length + 1;
  }
  return findings;
}

function blankPrivilegeStatements(text) {
  let result = text;
  const findings = [];
  let offset = 0;
  for (const statement of text.split(';')) {
    const head = PRIVILEGE_STATEMENT.exec(statement);
    if (head !== null) {
      const verbStart = head.index + head[0].length - head[1].length;
      const body = statement.slice(verbStart);
      if (/^(?:GRANT|REVOKE)/i.test(body)) {
        findings.push(...grantTableFindings(body, offset + verbStart));
      }
      const start = offset + verbStart;
      const end = offset + statement.length;
      result = result.slice(0, start) + blankOf(result.slice(start, end)) + result.slice(end);
    }
    offset += statement.length + 1;
  }
  return { text: result, findings };
}

function blankFromInsideCalls(text) {
  let result = text;
  FROM_INSIDE_CALL.lastIndex = 0;
  const calls = [...text.matchAll(FROM_INSIDE_CALL)];
  for (const call of calls) {
    let depth = 1;
    let position = call.index + call[0].length;
    while (position < result.length && depth > 0) {
      const character = result[position];
      if (character === '(') depth += 1;
      else if (character === ')') depth -= 1;
      else if (
        depth === 1 &&
        /^FROM(?![\w$])/i.test(result.slice(position, position + 5)) &&
        !isIdentifierChar(result[position - 1])
      ) {
        result = result.slice(0, position) + '    ' + result.slice(position + 4);
        position += 4;
        continue;
      }
      position += 1;
    }
  }
  return result;
}

function blankMatches(text, regex, keepTail = 0) {
  return text.replace(regex, (matched) =>
    keepTail === 0
      ? blankOf(matched)
      : blankOf(matched.slice(0, matched.length - keepTail)) +
        matched.slice(matched.length - keepTail),
  );
}

/**
 * Finds table names that are not written as schema.name in SQL text.
 * Returns `{ line, name }` entries; names are reported as written.
 */
export function scanSql(sql) {
  const stripped = stripSqlNoise(sql);
  const privileges = blankPrivilegeStatements(stripped);
  let text = privileges.text;
  text = blankMatches(text, DISTINCT_FROM);
  text = blankMatches(text, FROM_CURRENT);
  text = blankFromInsideCalls(text);
  text = blankMatches(text, TRIGGER_EVENT_CLAUSE, 2);
  text = blankMatches(text, ROW_LOCK_CLAUSE);
  text = blankMatches(text, CONFLICT_UPDATE);
  text = blankMatches(text, REFERENTIAL_ACTION);

  const ctes = new Set();
  for (const match of text.matchAll(CTE_NAME)) ctes.add(match[1].toLowerCase());

  const found = [];
  const report = (offset, length) => {
    found.push({
      line: lineOf(sql, offset),
      name: sql.slice(offset, offset + length).replace(/\s+/g, ''),
    });
  };
  for (const finding of privileges.findings) report(finding.offset, finding.length);

  for (const match of text.matchAll(TABLE_KEYWORDS)) {
    const keyword = match[1].toUpperCase();
    if (
      keyword === 'INTO' &&
      !/(?:INSERT|MERGE)\s*$/i.test(text.slice(Math.max(0, match.index - 24), match.index))
    ) {
      continue;
    }
    const relation = readRelation(text, match.index + match[0].length, {
      allowFunction: keyword === 'FROM' || keyword === 'JOIN',
    });
    if (relation === null || relation.isCall || isExemptRelation(relation.compact, ctes)) continue;
    report(relation.start, relation.raw.length);
  }

  for (const operand of [INDEX_OPERAND, TRIGGER_OPERAND, POLICY_OPERAND]) {
    for (const match of text.matchAll(operand)) {
      const relation = readRelation(text, match.index + match[0].length, { allowFunction: false });
      if (relation === null || isExemptRelation(relation.compact, ctes)) continue;
      report(relation.start, relation.raw.length);
    }
  }
  return dedupe(found);
}

function dedupe(findings) {
  const seen = new Set();
  const unique = [];
  for (const finding of findings) {
    const key = `${finding.line}\0${finding.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return unique.sort(
    (left, right) => left.line - right.line || left.name.localeCompare(right.name),
  );
}

function skipQuoted(source, start) {
  const quote = source[start];
  let position = start + 1;
  while (position < source.length) {
    if (source[position] === '\\') position += 2;
    else if (source[position] === quote) return position + 1;
    else position += 1;
  }
  return source.length;
}

const REGEX_PRECEDERS = new Set([...'=(,:[!&|?{};+-*%<>~^']);

function skipRegexLiteral(source, start) {
  let position = start + 1;
  let inClass = false;
  while (position < source.length) {
    const character = source[position];
    if (character === '\n') return null;
    if (character === '\\') position += 2;
    else {
      if (character === '[') inClass = true;
      else if (character === ']') inClass = false;
      else if (character === '/' && !inClass) return position + 1;
      position += 1;
    }
  }
  return null;
}

/** Index after the `}` that closes a `${` whose expression starts at `start`. */
function skipExpression(source, start) {
  let depth = 1;
  let position = start;
  let previous = '';
  while (position < source.length) {
    const character = source[position];
    if (character === '/' && source[position + 1] === '/') {
      while (position < source.length && source[position] !== '\n') position += 1;
      continue;
    }
    if (character === '/' && source[position + 1] === '*') {
      const close = source.indexOf('*/', position + 2);
      position = close === -1 ? source.length : close + 2;
      continue;
    }
    if (character === "'" || character === '"') {
      position = skipQuoted(source, position);
      previous = 'a';
      continue;
    }
    if (character === '`') {
      position = skipTemplate(source, position);
      previous = 'a';
      continue;
    }
    if (character === '/' && (previous === '' || REGEX_PRECEDERS.has(previous))) {
      const end = skipRegexLiteral(source, position);
      if (end !== null) {
        position = end;
        previous = 'a';
        continue;
      }
    }
    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return position + 1;
    }
    if (!/\s/.test(character)) previous = character;
    position += 1;
  }
  return source.length;
}

/** Index after the closing backtick of the template literal that opens at `start`. */
function skipTemplate(source, start) {
  let position = start + 1;
  while (position < source.length) {
    const character = source[position];
    if (character === '\\') position += 2;
    else if (character === '`') return position + 1;
    else if (character === '$' && source[position + 1] === '{') {
      position = skipExpression(source, position + 2);
    } else position += 1;
  }
  return source.length;
}

/** Copy of the source with comments blanked; strings, templates and regex literals stay intact. */
function blankTypeScriptComments(source) {
  const out = [];
  let position = 0;
  let previous = '';
  while (position < source.length) {
    const character = source[position];
    if (character === '/' && source[position + 1] === '/') {
      while (position < source.length && source[position] !== '\n') {
        out.push(' ');
        position += 1;
      }
      continue;
    }
    if (character === '/' && source[position + 1] === '*') {
      const close = source.indexOf('*/', position + 2);
      const end = close === -1 ? source.length : close + 2;
      out.push(blankOf(source.slice(position, end)));
      position = end;
      continue;
    }
    let end = null;
    if (character === "'" || character === '"') end = skipQuoted(source, position);
    else if (character === '`') end = skipTemplate(source, position);
    else if (character === '/' && (previous === '' || REGEX_PRECEDERS.has(previous))) {
      end = skipRegexLiteral(source, position);
    }
    if (end !== null) {
      out.push(source.slice(position, end));
      position = end;
      previous = 'a';
      continue;
    }
    out.push(character);
    if (!/\s/.test(character)) previous = character;
    position += 1;
  }
  return out.join('');
}

/** Body of a template literal with every `${…}` replaced by the interpolation placeholder. */
function readTemplateBody(source, start) {
  const end = skipTemplate(source, start);
  const closed = source[end - 1] === '`' && end - 1 > start;
  const bodyEnd = closed ? end - 1 : end;
  let text = '';
  let position = start + 1;
  while (position < bodyEnd) {
    if (source[position] === '\\') {
      text += ' ';
      position += 2;
    } else if (source[position] === '$' && source[position + 1] === '{') {
      const expressionEnd = skipExpression(source, position + 2);
      const newlines = source.slice(position, expressionEnd).replace(/[^\n]/g, '');
      text += INTERPOLATION + newlines;
      position = expressionEnd;
    } else {
      text += source[position];
      position += 1;
    }
  }
  return { text, bodyStart: start + 1 };
}

function skipGenericArguments(source, from) {
  let depth = 0;
  let position = from;
  while (position < source.length) {
    const character = source[position];
    if (character === '<') depth += 1;
    else if (character === '>' && source[position - 1] !== '=') {
      depth -= 1;
      if (depth === 0) return position + 1;
    } else if (character === ';') return null;
    position += 1;
  }
  return null;
}

function sqlTemplates(source) {
  const templates = [];
  for (const match of source.matchAll(/(?<![\w$.])sql(?=\s*[<`])/g)) {
    let position = skipSpace(source, match.index + match[0].length);
    if (source[position] === '<') {
      const after = skipGenericArguments(source, position);
      if (after === null) continue;
      position = skipSpace(source, after);
    }
    if (source[position] !== '`') continue;
    templates.push(readTemplateBody(source, position));
  }
  return templates;
}

function literalsOf(source, from) {
  const literals = [];
  let position = skipSpace(source, from);
  if (source[position] === '[') {
    const close = source.indexOf(']', position);
    const end = close === -1 ? source.length : close;
    for (const literal of source
      .slice(position + 1, end)
      .matchAll(/(['"`])((?:(?!\1)[^\\])*)\1/g)) {
      literals.push({ offset: position + 1 + literal.index + 1, value: literal[2] });
    }
    return literals;
  }
  const quote = source[position];
  if (quote === "'" || quote === '"' || quote === '`') {
    const end = skipQuoted(source, position);
    literals.push({ offset: position + 1, value: source.slice(position + 1, end - 1) });
  }
  return literals;
}

function tableOfKyselyLiteral(value) {
  const first = value
    .trim()
    .split(/\s+as\s+/i)[0]
    .trim();
  return first.split(/\s+/)[0];
}

/** Finds Kysely table names and `sql` template text that are not schema-qualified. */
export function scanTypeScript(source) {
  const code = blankTypeScriptComments(source);
  const ctes = new Set();
  for (const match of code.matchAll(/\.(?:with|withRecursive)\s*\(\s*(['"`])([A-Za-z_][\w$]*)/g)) {
    ctes.add(match[2].toLowerCase());
  }
  const found = [];
  const callPattern = new RegExp(`\\.(?:${KYSELY_TABLE_METHODS})\\s*\\(`, 'g');
  for (const call of code.matchAll(callPattern)) {
    for (const literal of literalsOf(code, call.index + call[0].length)) {
      if (literal.value.includes('${')) continue;
      const table = tableOfKyselyLiteral(literal.value);
      if (table.length === 0 || table.includes('.') || ctes.has(table.toLowerCase())) continue;
      found.push({ line: lineOf(source, literal.offset), name: table });
    }
  }
  for (const template of sqlTemplates(code)) {
    const baseLine = lineOf(source, template.bodyStart);
    for (const finding of scanSql(template.text)) {
      found.push({ line: baseLine + finding.line - 1, name: finding.name });
    }
  }
  return dedupe(found);
}

/** Which scanner applies to a repository-relative path, or null when it is not checked. */
export function scannerFor(path) {
  const normalized = String(path).replaceAll('\\', '/');
  if (
    normalized.startsWith(`${ADAPTER_SOURCE_DIR}/`) &&
    /\.tsx?$/.test(normalized) &&
    !/\.test\.tsx?$/.test(normalized)
  ) {
    return 'typescript';
  }
  const migration = /^db\/migrations\/(?:V(\d{3})__[^/]+|R__[^/]+)\.sql$/.exec(normalized);
  if (migration === null) return null;
  if (migration[1] === undefined) return 'sql';
  return Number(migration[1]) >= FIRST_CHECKED_MIGRATION ? 'sql' : null;
}

/** Scans one file's text; returns `{ path, line, name }` findings. */
export function scanFile(path, text) {
  const scanner = scannerFor(path);
  if (scanner === null) return [];
  const findings = scanner === 'sql' ? scanSql(text) : scanTypeScript(text);
  return findings.map((finding) => ({ path, line: finding.line, name: finding.name }));
}

function walk(root, relative) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(join(root, relative), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return found;
    throw error;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) found.push(...walk(root, child));
    else if (entry.isFile()) found.push(child);
  }
  return found;
}

/** CLI entry: 0 clean, 1 on any unqualified table, 2 when a file cannot be listed or read. */
export function main(argv = [], options = {}) {
  const asJson = argv.includes('--json');
  const unknown = argv.filter((argument) => argument !== '--json');
  if (unknown.length > 0) {
    console.error(`check-qualified-sql: unknown argument ${unknown[0]}`);
    return 2;
  }
  const root = options.root ?? process.cwd();
  const readFile = options.readFile ?? ((file) => readFileSync(join(root, file), 'utf8'));
  try {
    const files =
      options.files ?? [...walk(root, ADAPTER_SOURCE_DIR), ...walk(root, MIGRATION_DIR)].sort();
    const findings = [];
    for (const file of files) {
      if (scannerFor(file) === null) continue;
      let text;
      try {
        text = readFile(file);
      } catch (error) {
        throw new Error(`cannot read ${file}: ${error.message}`);
      }
      findings.push(...scanFile(file, String(text)));
    }
    if (asJson) {
      console.log(JSON.stringify({ findings }));
    } else {
      for (const finding of findings) {
        console.error(`${finding.path}:${finding.line}: unqualified table "${finding.name}"`);
      }
      if (findings.length === 0) console.log('All table references are schema-qualified.');
    }
    return findings.length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`check-qualified-sql: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
