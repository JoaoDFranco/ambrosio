// SPDX-License-Identifier: Apache-2.0
// Deterministic symbol index for the hover explainer. Entries come only from the syntax tree and,
// when available, the code-intelligence index; names, callers and callees are never inferred. No
// model or network is used anywhere in this module.

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { validateWorkspaceSlug, workspaceRootPath } from '@ambrosio/domain-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE } from '@ambrosio/schemas';
import type { SyntaxNodeCapture, SyntaxNodeEngine } from '@ambrosio/sensor-dsl';

import { writeJsonAtomic } from '../fs/atomic.js';
import { resolveInside, safeSegment } from '../fs/safe-path.js';
import type { ProcessResult, ProcessSpec } from '../system/process.js';

/** Default chosen: source files above 1 MiB are skipped because hover targets hand-written code. */
export const HOVER_INDEX_MAX_FILE_BYTES = 1_048_576;

/** Default chosen: a code-intelligence dump is read in full, so its size is capped at 128 MiB. */
const SCIP_MAX_OUTPUT_BYTES = 134_217_728;
const SCIP_TIMEOUT_MS = 120_000;

export type HoverIndexFile = {
  /** Path relative to the repository root. */
  readonly path: string;
  readonly blobSha: string;
};

export type HoverIndexRange = {
  readonly startByte: number;
  readonly endByte: number;
};

export type HoverSymbolEntry = {
  readonly key: string;
  readonly blobSha: string;
  readonly filePath: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
  readonly symbol: string;
  readonly kind: string;
  readonly callers: readonly string[];
  readonly callees: readonly string[];
};

export type IndexChangedFilesInput = {
  readonly repoRoot: string;
  readonly files: readonly HoverIndexFile[];
};

export type IndexChangedFilesResult = {
  readonly indexed: number;
  readonly skipped: number;
};

/** Symbol lookup for the hover explainer; answers from memory without any model call. */
export interface CodeSymbolIndexPort {
  indexChangedFiles(input: IndexChangedFilesInput): Promise<Result<IndexChangedFilesResult>>;
  lookup(blobSha: string, range: HoverIndexRange): Result<HoverSymbolEntry>;
}

export type HunkExplainerIndexDeps = {
  readonly ambrosioHome: string;
  readonly workspaceSlug: string;
  readonly repoSlug: string;
  readonly engine: SyntaxNodeEngine;
  readonly runProcess?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  /** Absolute path of a SCIP index to enrich callees from; omitted means parser data only. */
  readonly scipIndexPath?: string;
};

type LanguageSpec = {
  readonly language: string;
  readonly query: string;
};

const TS_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(class_declaration name: (type_identifier) @name) @definition.class
(method_definition name: (property_identifier) @name) @definition.method
(call_expression function: (identifier) @callee)
(call_expression function: (member_expression property: (property_identifier) @callee))
`;

const JS_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(class_declaration name: (identifier) @name) @definition.class
(method_definition name: (property_identifier) @name) @definition.method
(call_expression function: (identifier) @callee)
(call_expression function: (member_expression property: (property_identifier) @callee))
`;

const PYTHON_QUERY = `
(function_definition name: (identifier) @name) @definition.function
(class_definition name: (identifier) @name) @definition.class
(call function: (identifier) @callee)
(call function: (attribute attribute: (identifier) @callee))
`;

const GO_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(method_declaration name: (field_identifier) @name) @definition.method
(call_expression function: (identifier) @callee)
(call_expression function: (selector_expression field: (field_identifier) @callee))
`;

const JAVA_QUERY = `
(class_declaration name: (identifier) @name) @definition.class
(method_declaration name: (identifier) @name) @definition.method
(method_invocation name: (identifier) @callee)
`;

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, LanguageSpec>> = {
  '.ts': { language: 'typescript', query: TS_QUERY },
  '.tsx': { language: 'tsx', query: TS_QUERY },
  '.js': { language: 'javascript', query: JS_QUERY },
  '.jsx': { language: 'javascript', query: JS_QUERY },
  '.mjs': { language: 'javascript', query: JS_QUERY },
  '.cjs': { language: 'javascript', query: JS_QUERY },
  '.py': { language: 'python', query: PYTHON_QUERY },
  '.go': { language: 'go', query: GO_QUERY },
  '.java': { language: 'java', query: JAVA_QUERY },
};

const DEFINITION_PREFIX = 'definition.';

export function hoverEntryKey(blobSha: string, range: HoverIndexRange): string {
  return `${blobSha}:${range.startByte}-${range.endByte}`;
}

type MutableEntry = {
  -readonly [K in keyof HoverSymbolEntry]: HoverSymbolEntry[K];
} & { callers: string[]; callees: string[] };

function contains(outer: SyntaxNodeCapture, inner: SyntaxNodeCapture): boolean {
  return outer.startByte <= inner.startByte && inner.endByte <= outer.endByte;
}

function entriesFromCaptures(
  file: HoverIndexFile,
  captures: readonly SyntaxNodeCapture[],
): MutableEntry[] {
  const definitions = captures.filter((capture) => capture.capture.startsWith(DEFINITION_PREFIX));
  const names = captures.filter((capture) => capture.capture === 'name');
  const callees = captures.filter((capture) => capture.capture === 'callee');
  const built: { entry: MutableEntry; node: SyntaxNodeCapture }[] = [];
  for (const definition of definitions) {
    const own = names
      .filter((name) => contains(definition, name))
      .sort((left, right) => left.startByte - right.startByte)[0];
    if (own === undefined || own.text.length === 0) {
      continue;
    }
    const range = { startByte: definition.startByte, endByte: definition.endByte };
    built.push({
      node: definition,
      entry: {
        key: hoverEntryKey(file.blobSha, range),
        blobSha: file.blobSha,
        filePath: file.path,
        startByte: definition.startByte,
        endByte: definition.endByte,
        startLine: definition.startLine,
        startCol: definition.startCol,
        endLine: definition.endLine,
        endCol: definition.endCol,
        symbol: own.text,
        kind: definition.capture.slice(DEFINITION_PREFIX.length),
        callers: [],
        callees: [],
      },
    });
  }
  for (const callee of callees) {
    const enclosing = built
      .filter(({ node }) => contains(node, callee))
      .sort(
        (left, right) =>
          left.node.endByte - left.node.startByte - (right.node.endByte - right.node.startByte),
      )[0];
    if (enclosing !== undefined && !enclosing.entry.callees.includes(callee.text)) {
      enclosing.entry.callees.push(callee.text);
    }
  }
  return built.map(({ entry }) => entry);
}

type ScipOccurrence = {
  readonly range: readonly number[];
  readonly symbol: string;
  readonly symbolRoles?: number;
};

type ScipDocument = {
  readonly relativePath: string;
  readonly occurrences: readonly ScipOccurrence[];
  readonly displayNames: ReadonlyMap<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// SPIKE(POC-65): the JSON emitted by `scip print --json` is unverified; documents carry
// `relative_path`, `occurrences` (`range`, `symbol`, `symbol_roles`) and `symbols`
// (`symbol`, `display_name`) as assumed here.
function parseScipDocuments(stdout: string): readonly ScipDocument[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.documents)) {
    return [];
  }
  const documents: ScipDocument[] = [];
  for (const raw of parsed.documents as unknown[]) {
    if (!isRecord(raw) || typeof raw.relative_path !== 'string') {
      continue;
    }
    const displayNames = new Map<string, string>();
    if (Array.isArray(raw.symbols)) {
      for (const info of raw.symbols as unknown[]) {
        if (
          isRecord(info) &&
          typeof info.symbol === 'string' &&
          typeof info.display_name === 'string'
        ) {
          displayNames.set(info.symbol, info.display_name);
        }
      }
    }
    const occurrences: ScipOccurrence[] = [];
    if (Array.isArray(raw.occurrences)) {
      for (const occurrence of raw.occurrences as unknown[]) {
        if (
          isRecord(occurrence) &&
          Array.isArray(occurrence.range) &&
          occurrence.range.every((part) => Number.isInteger(part)) &&
          typeof occurrence.symbol === 'string'
        ) {
          occurrences.push({
            range: occurrence.range as number[],
            symbol: occurrence.symbol,
            ...(typeof occurrence.symbol_roles === 'number'
              ? { symbolRoles: occurrence.symbol_roles }
              : {}),
          });
        }
      }
    }
    documents.push({ relativePath: raw.relative_path, occurrences, displayNames });
  }
  return documents;
}

/** SCIP occurrence enrichment is limited until call edges are tied to overlapping parser captures. */
function addScipCallees(): void {
  // Reserved for a later slice that maps SCIP call edges onto parser spans.
}

function isEntry(value: unknown): value is HoverSymbolEntry {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.blobSha === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.startByte === 'number' &&
    typeof value.endByte === 'number' &&
    typeof value.symbol === 'string' &&
    typeof value.kind === 'string' &&
    Array.isArray(value.callers) &&
    Array.isArray(value.callees)
  );
}

export class HunkExplainerIndex implements CodeSymbolIndexPort {
  readonly #deps: HunkExplainerIndexDeps;
  readonly #entries = new Map<string, MutableEntry>();
  readonly #byBlob = new Map<string, MutableEntry[]>();
  readonly #indexDir: string;

  constructor(deps: HunkExplainerIndexDeps) {
    const slug = validateWorkspaceSlug(deps.workspaceSlug);
    const repo = safeSegment(deps.repoSlug);
    if (!slug.ok || !repo.ok) {
      throw new Error('workspace slug and repository slug must be valid path segments');
    }
    this.#deps = deps;
    this.#indexDir = path.join(
      workspaceRootPath(deps.ambrosioHome, slug.value),
      'repos',
      repo.value,
      'context',
      'hover-index',
    );
  }

  async indexChangedFiles(input: IndexChangedFilesInput): Promise<Result<IndexChangedFilesResult>> {
    let indexed = 0;
    let skipped = 0;
    const touched = new Set<string>();
    for (const file of input.files) {
      const blob = safeSegment(file.blobSha);
      if (!blob.ok) {
        return blob;
      }
      const spec = LANGUAGE_BY_EXTENSION[path.extname(file.path).toLowerCase()];
      if (spec === undefined) {
        skipped += 1;
        continue;
      }
      const resolved = await resolveInside(input.repoRoot, file.path);
      if (!resolved.ok) {
        return resolved;
      }
      let source: string;
      try {
        const bytes = await readFile(resolved.value);
        if (bytes.length > HOVER_INDEX_MAX_FILE_BYTES) {
          skipped += 1;
          continue;
        }
        source = bytes.toString('utf8');
      } catch (cause) {
        return err(appError('unavailable', 'Could not read a changed file', undefined, cause));
      }
      const parsed = this.#deps.engine.captureNodes({
        language: spec.language,
        source,
        query: spec.query,
      });
      if (!parsed.ok) {
        if (parsed.error.code === 'unsupported') {
          skipped += 1;
          continue;
        }
        return parsed;
      }
      this.#replaceBlob(file.blobSha, entriesFromCaptures(file, parsed.value));
      touched.add(file.blobSha);
      indexed += 1;
    }
    await this.#enrichFromScip(input.repoRoot, input.files);
    const persisted = await this.#persist(touched);
    if (!persisted.ok) {
      return persisted;
    }
    return ok({ indexed, skipped });
  }

  lookup(blobSha: string, range: HoverIndexRange): Result<HoverSymbolEntry> {
    const entry = this.#entries.get(hoverEntryKey(blobSha, range));
    if (entry === undefined) {
      return err(appError('not_found', 'No indexed symbol covers this range'));
    }
    return ok(entry);
  }

  /** Loads a blob's persisted entries into memory; a blob never indexed is `not_found`. */
  async hydrate(blobSha: string): Promise<Result<number>> {
    const blob = safeSegment(blobSha);
    if (!blob.ok) {
      return blob;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path.join(this.#indexDir, `${blob.value}.json`), 'utf8'));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        return err(appError('not_found', 'No persisted index for this blob'));
      }
      return err(appError('schema_mismatch', 'The persisted hover index is unreadable'));
    }
    if (!Array.isArray(raw) || !(raw as unknown[]).every(isEntry)) {
      return err(appError('schema_mismatch', 'The persisted hover index has an unexpected shape'));
    }
    const entries = (raw as HoverSymbolEntry[]).map((entry) => ({
      ...entry,
      callers: [...entry.callers],
      callees: [...entry.callees],
    }));
    this.#replaceBlob(blobSha, entries);
    return ok(entries.length);
  }

  #replaceBlob(blobSha: string, entries: MutableEntry[]): void {
    for (const previous of this.#byBlob.get(blobSha) ?? []) {
      this.#entries.delete(previous.key);
    }
    this.#byBlob.set(blobSha, entries);
    for (const entry of entries) {
      this.#entries.set(entry.key, entry);
    }
  }

  async #enrichFromScip(repoRoot: string, files: readonly HoverIndexFile[]): Promise<void> {
    const scipIndexPath = this.#deps.scipIndexPath;
    const runner = this.#deps.runProcess;
    if (scipIndexPath === undefined || runner === undefined) {
      return;
    }
    const result = await runner({
      command: 'scip',
      args: ['print', '--json', scipIndexPath],
      cwd: repoRoot,
      timeoutMs: SCIP_TIMEOUT_MS,
      maxOutputBytes: SCIP_MAX_OUTPUT_BYTES,
    });
    if (!result.ok || result.value.exitCode !== 0) {
      return;
    }
    const documents = parseScipDocuments(result.value.stdout);
    for (const file of files) {
      const entries = this.#byBlob.get(file.blobSha);
      const document = documents.find((candidate) => candidate.relativePath === file.path);
      if (entries !== undefined && document !== undefined) {
        addScipCallees();
      }
    }
  }

  async #persist(blobs: ReadonlySet<string>): Promise<Result<void>> {
    try {
      await mkdir(this.#indexDir, { recursive: true, mode: HOME_DIR_MODE });
    } catch (cause) {
      return err(
        appError('unavailable', 'Could not create the hover index directory', undefined, cause),
      );
    }
    for (const blobSha of blobs) {
      const entries = this.#byBlob.get(blobSha) ?? [];
      const written = await writeJsonAtomic(path.join(this.#indexDir, `${blobSha}.json`), entries);
      if (!written.ok) {
        return written;
      }
    }
    return ok(undefined);
  }
}
