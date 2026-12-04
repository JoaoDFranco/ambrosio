// SPDX-License-Identifier: Apache-2.0
// Extracts table and column metadata from DDL files of a repository checkout. Only files that
// match the watch globs inside the repository root are read; data statements are never parsed,
// and no query log, production catalogue or row value is ever consulted.

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import sqlParserPkg from 'node-sql-parser';

import { resolveInside } from '../fs/safe-path.js';

const { Parser } = sqlParserPkg;

export type SchemaDialect = 'postgresql' | 'mysql' | 'ansi';

export type ExtractedColumn = {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
};

export type ExtractedAsset = {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly ExtractedColumn[];
  readonly sourcePath: string;
  /** Git blob id of the file content, so a proposal can cite the exact version it read. */
  readonly blobSha: string;
};

export type SkippedStatement = {
  readonly sourcePath: string;
  readonly reason: 'unparseable_ddl';
};

export type RepoSchemaExtraction = {
  readonly assets: readonly ExtractedAsset[];
  readonly skipped: readonly SkippedStatement[];
};

const PARSER_DATABASE: Readonly<Record<SchemaDialect, string>> = {
  postgresql: 'PostgresQL',
  mysql: 'MySQL',
  // Default chosen: the PostgreSQL grammar is the closest to the standard dialect.
  ansi: 'PostgresQL',
};

const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set(['.git', 'node_modules']);

const CREATE_TABLE =
  /^create\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?table\b/i;

function globToRegExp(glob: string): RegExp {
  let source = '';
  let index = 0;
  while (index < glob.length) {
    const char = glob.charAt(index);
    if (char === '*') {
      if (glob.charAt(index + 1) === '*') {
        if (glob.charAt(index + 2) === '/') {
          source += '(?:.*/)?';
          index += 3;
        } else {
          source += '.*';
          index += 2;
        }
      } else {
        source += '[^/]*';
        index += 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      index += 1;
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      index += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

async function listFiles(root: string, relativeDir: string): Promise<string[]> {
  const entries = await readdir(path.join(root, relativeDir), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
    const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        files.push(...(await listFiles(root, relative)));
      }
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

/** Splits SQL text into statements, honouring comments, quotes and dollar-quoted bodies. */
function splitStatements(text: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);
    if (char === '-' && next === '-') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      current += ' ';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      let end = index + 1;
      while (end < text.length) {
        if (text.charAt(end) === char) {
          if (text.charAt(end + 1) === char) {
            end += 2;
            continue;
          }
          break;
        }
        end += 1;
      }
      current += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (char === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(index));
      if (tag !== null) {
        const close = text.indexOf(tag[0], index + tag[0].length);
        const end = close === -1 ? text.length : close + tag[0].length;
        current += text.slice(index, end);
        index = end;
        continue;
      }
    }
    if (char === ';') {
      statements.push(current.trim());
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  statements.push(current.trim());
  return statements.filter((statement) => statement.length > 0);
}

type ColumnRefLike = { readonly column?: unknown };

function columnNameOf(ref: unknown): string | null {
  if (typeof ref !== 'object' || ref === null) {
    return null;
  }
  const column = (ref as ColumnRefLike).column;
  if (typeof column === 'string') {
    return column;
  }
  if (typeof column === 'object' && column !== null) {
    const expr = (column as { expr?: unknown }).expr;
    if (typeof expr === 'object' && expr !== null) {
      const value = (expr as { value?: unknown }).value;
      return typeof value === 'string' ? value : null;
    }
  }
  return null;
}

function typeOf(definition: unknown): string {
  if (typeof definition !== 'object' || definition === null) {
    return 'unknown';
  }
  const { dataType, length, scale } = definition as {
    dataType?: unknown;
    length?: unknown;
    scale?: unknown;
  };
  const base = typeof dataType === 'string' ? dataType.toLowerCase() : 'unknown';
  if (typeof length === 'number') {
    return typeof scale === 'number' ? `${base}(${length},${scale})` : `${base}(${length})`;
  }
  return base;
}

type CreateDefinition = {
  readonly resource?: unknown;
  readonly column?: unknown;
  readonly definition?: unknown;
  readonly nullable?: { readonly type?: unknown } | null;
  readonly primary_key?: unknown;
  readonly constraint_type?: unknown;
};

function primaryKeyColumns(definitions: readonly CreateDefinition[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const definition of definitions) {
    if (
      definition.resource === 'constraint' &&
      typeof definition.constraint_type === 'string' &&
      definition.constraint_type.toLowerCase() === 'primary key' &&
      Array.isArray((definition as { definition?: unknown }).definition)
    ) {
      for (const ref of (definition as { definition: unknown[] }).definition) {
        const name = columnNameOf(ref);
        if (name !== null) {
          names.add(name);
        }
      }
    }
  }
  return names;
}

function columnsOf(definitions: readonly CreateDefinition[]): readonly ExtractedColumn[] {
  const keyed = primaryKeyColumns(definitions);
  const columns: ExtractedColumn[] = [];
  for (const definition of definitions) {
    if (definition.resource !== 'column') {
      continue;
    }
    const name = columnNameOf(definition.column);
    if (name === null) {
      continue;
    }
    const notNull =
      typeof definition.nullable?.type === 'string' &&
      definition.nullable.type.toLowerCase() === 'not null';
    columns.push({
      name,
      type: typeOf(definition.definition),
      nullable: !(notNull || definition.primary_key !== undefined || keyed.has(name)),
    });
  }
  return columns;
}

function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

export class RepoSchemaExtractor {
  async extract(input: {
    readonly repoRoot: string;
    readonly watchGlobs: readonly string[];
    readonly dialect: SchemaDialect;
  }): Promise<Result<RepoSchemaExtraction>> {
    if (!path.isAbsolute(input.repoRoot)) {
      return err(appError('validation_failed', 'Repository root must be absolute'));
    }
    for (const glob of input.watchGlobs) {
      if (
        glob.length === 0 ||
        path.isAbsolute(glob) ||
        glob.split('/').includes('..') ||
        glob.includes('\0')
      ) {
        return err(
          appError(
            'validation_failed',
            'Watch globs must be relative and stay inside the repository',
          ),
        );
      }
    }
    const matchers = input.watchGlobs.map(globToRegExp);
    let candidates: string[];
    try {
      candidates = (await listFiles(input.repoRoot, '')).filter((file) =>
        matchers.some((matcher) => matcher.test(file)),
      );
    } catch (cause) {
      return err(appError('unavailable', 'Could not scan the repository', undefined, cause));
    }

    const parser = new Parser();
    const database = PARSER_DATABASE[input.dialect];
    const defaultSchema = input.dialect === 'mysql' ? 'default' : 'public';
    const assets: ExtractedAsset[] = [];
    const skipped: SkippedStatement[] = [];

    for (const relative of candidates) {
      const resolved = await resolveInside(input.repoRoot, relative);
      if (!resolved.ok) {
        return resolved;
      }
      let content: Buffer;
      try {
        content = await readFile(resolved.value);
      } catch (cause) {
        return err(appError('unavailable', 'Could not read a schema file', undefined, cause));
      }
      const blobSha = gitBlobSha(content);
      for (const statement of splitStatements(content.toString('utf8'))) {
        if (!CREATE_TABLE.test(statement)) {
          continue;
        }
        try {
          const parsed = parser.astify(statement, { database });
          const list = Array.isArray(parsed) ? parsed : [parsed];
          for (const ast of list) {
            const tables = (ast as { table?: unknown }).table;
            const definitions = (ast as { create_definitions?: unknown }).create_definitions;
            if (!Array.isArray(tables) || !Array.isArray(definitions)) {
              continue;
            }
            const first = tables[0] as { db?: unknown; table?: unknown } | undefined;
            if (typeof first?.table !== 'string') {
              continue;
            }
            assets.push({
              schema: typeof first.db === 'string' ? first.db : defaultSchema,
              table: first.table,
              columns: columnsOf(definitions as CreateDefinition[]),
              sourcePath: relative,
              blobSha,
            });
          }
        } catch {
          skipped.push({ sourcePath: relative, reason: 'unparseable_ddl' });
        }
      }
    }
    return ok({ assets, skipped });
  }
}
