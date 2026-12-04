// SPDX-License-Identifier: Apache-2.0
// Filesystem pack source: reads pack directories without executing, following or widening anything.

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { PackSource, WorkspacePackLoad } from '@ambrosio/app-packs';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { validateById, type Layer } from '@ambrosio/schemas';
import { parseDocument } from 'yaml';

import { resolveInside } from './safe-path.js';

/** Largest single pack file the loader reads. */
export const PACK_MAX_FILE_BYTES = 1_048_576;

/** Extensions that are listed with a hash and never imported, required or executed. */
export const PACK_SCRIPT_EXTENSIONS: readonly string[] = ['.mjs', '.js', '.sh', '.py'];

export const PACK_MANIFEST_FILE = 'pack.yaml';

const PACK_MANIFEST_SCHEMA_ID = 'ambrosio.pack-manifest@1';
const PACKAGE_MANIFEST_SCHEMA_ID = 'ambrosio.package-manifest@2';
const PACKAGE_MANIFEST_FILE = 'ambrosio-package.yaml';

const KNOWN_CONTENT_KINDS: ReadonlySet<string> = new Set([
  'agents',
  'brainlifts',
  'conventions',
  'flavours',
  'hooks',
  'models',
  'packages',
  'policies',
  'rubrics',
  'settings',
  'skills',
  'templates',
  'unit-flavours',
  'work-kinds',
  'workflows',
]);

export type PackIssue = {
  readonly path: string;
  readonly jsonPath: string;
  readonly message: string;
};

export type PackDirectory = {
  readonly dir: string;
  readonly layer: Layer;
  readonly source: string;
  readonly trusted: boolean;
  /** When true a missing directory is skipped instead of failing the load. */
  readonly optional?: boolean;
};

type LegacyTree = Readonly<
  Record<
    string,
    { readonly content: string; readonly frontmatter?: Readonly<Record<string, unknown>> }
  >
>;

export type FsPackSourceOptions = {
  readonly directories: readonly PackDirectory[];
  /** Pure upgrader from the blueprint domain, injected by the composition root. */
  readonly upgradeLegacyManifest?: (tree: LegacyTree) => Result<unknown, AppError>;
};

export type PackFileHash = { readonly path: string; readonly sha256: string };

export type FsLoadedPack = WorkspacePackLoad & {
  readonly fileHashes: readonly PackFileHash[];
  readonly contentHash: string;
};

/**
 * Parses YAML with the core schema only: no custom tags, no duplicate keys, bounded aliases.
 * Unresolved tags and every parser warning are treated as failures.
 */
export function parseSafeYaml(text: string): Result<unknown, AppError> {
  try {
    const document = parseDocument(text, { schema: 'core', customTags: [], uniqueKeys: true });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem !== undefined) {
      return err(
        appError(
          'validation_failed',
          `YAML rejected: ${problem.message.split('\n')[0] ?? 'invalid'}`,
        ),
      );
    }
    return ok(document.toJS({ maxAliasCount: 100 }) as unknown);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message.split('\n')[0] : 'YAML parse failed';
    return err(
      appError(
        'validation_failed',
        `YAML rejected: ${message ?? 'YAML parse failed'}`,
        undefined,
        cause,
      ),
    );
  }
}

function issueDetails(error: AppError): readonly { path: string; message: string }[] {
  const raw = error.details?.['issues'];
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((item: unknown) => {
      const record = item as { path?: unknown; message?: unknown };
      return {
        path: typeof record.path === 'string' ? record.path : '',
        message: typeof record.message === 'string' ? record.message : error.message,
      };
    });
  }
  return [{ path: '', message: error.message }];
}

/** Returns `sha256:<hex>` of the bytes. */
export function hashBytes(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isScript(file: string): boolean {
  return PACK_SCRIPT_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

async function assertPlainPath(root: string, relative: string): Promise<string | null> {
  const resolved = await resolveInside(root, relative);
  if (!resolved.ok) {
    return resolved.error.message;
  }
  let current = root;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch {
      return 'Listed content does not exist';
    }
    if (stat.isSymbolicLink()) {
      return 'Symbolic links are refused';
    }
  }
  return null;
}

type RawFile = { readonly path: string; readonly bytes: Buffer };

async function collectFiles(
  root: string,
  relative: string,
  out: RawFile[],
  issues: PackIssue[],
): Promise<void> {
  const unsafe = await assertPlainPath(root, relative);
  if (unsafe !== null) {
    issues.push({ path: relative, jsonPath: '', message: unsafe });
    return;
  }
  const absolute = path.join(root, relative);
  const stat = await lstat(absolute);
  if (stat.isDirectory()) {
    const names = (await readdir(absolute)).sort();
    for (const name of names) {
      await collectFiles(root, `${relative}/${name}`, out, issues);
    }
    return;
  }
  if (!stat.isFile()) {
    issues.push({ path: relative, jsonPath: '', message: 'Only regular files are allowed' });
    return;
  }
  if (stat.size > PACK_MAX_FILE_BYTES) {
    issues.push({ path: relative, jsonPath: '', message: 'File exceeds the pack file size limit' });
    return;
  }
  out.push({ path: relative, bytes: await readFile(absolute) });
}

function contentKindOf(entry: string): string {
  const first = entry.split('/')[0] ?? entry;
  return first.replace(/\.[^.]+$/, '');
}

function parseContent(file: RawFile, issues: PackIssue[]): unknown {
  const extension = path.extname(file.path).toLowerCase();
  if (isScript(file.path)) {
    return { script: true, sha256: hashBytes(file.bytes) };
  }
  const text = file.bytes.toString('utf8');
  if (extension === '.yaml' || extension === '.yml') {
    const parsed = parseSafeYaml(text);
    if (!parsed.ok) {
      issues.push({ path: file.path, jsonPath: '', message: parsed.error.message });
      return null;
    }
    return parsed.value;
  }
  if (extension === '.json') {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      issues.push({ path: file.path, jsonPath: '', message: 'Invalid JSON' });
      return null;
    }
  }
  return text;
}

function checkPackages(
  files: readonly RawFile[],
  parsed: ReadonlyMap<string, unknown>,
  options: FsPackSourceOptions,
  issues: PackIssue[],
): void {
  const groups = new Map<string, Map<string, RawFile>>();
  for (const file of files) {
    const segments = file.path.split('/');
    if (segments[0] !== 'packages' || segments.length < 3) {
      continue;
    }
    const folder = `packages/${segments[1] ?? ''}`;
    const group = groups.get(folder) ?? new Map<string, RawFile>();
    group.set(segments.slice(2).join('/'), file);
    groups.set(folder, group);
  }
  for (const [folder, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const manifestFile = group.get(PACKAGE_MANIFEST_FILE);
    if (manifestFile !== undefined) {
      const checked = validateById(PACKAGE_MANIFEST_SCHEMA_ID, parsed.get(manifestFile.path));
      if (!checked.ok) {
        for (const detail of issueDetails(checked.error)) {
          issues.push({ path: manifestFile.path, jsonPath: detail.path, message: detail.message });
        }
      }
      continue;
    }
    if (group.has('agent.yaml') && group.has('blueprint.yaml')) {
      if (options.upgradeLegacyManifest === undefined) {
        issues.push({
          path: folder,
          jsonPath: '',
          message: 'Legacy agent folder found but no upgrader is configured',
        });
        continue;
      }
      const tree: Record<string, { content: string }> = {};
      for (const [name, file] of group.entries()) {
        tree[name] = { content: file.bytes.toString('utf8') };
      }
      const upgraded = options.upgradeLegacyManifest(tree);
      if (!upgraded.ok) {
        issues.push({ path: folder, jsonPath: '', message: upgraded.error.message });
      }
    }
  }
}

/** Reads packs from configured directories; content is parsed as data and scripts are never run. */
export class FsPackSource implements PackSource {
  readonly #options: FsPackSourceOptions;

  constructor(options: FsPackSourceOptions) {
    this.#options = options;
  }

  async loadWorkspacePacks(): Promise<Result<readonly WorkspacePackLoad[], AppError>> {
    const loads: FsLoadedPack[] = [];
    for (const directory of this.#options.directories) {
      const loaded = await this.loadPack(directory);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value !== null) {
        loads.push(loaded.value);
      }
    }
    return ok(loads);
  }

  async loadPack(directory: PackDirectory): Promise<Result<FsLoadedPack | null, AppError>> {
    const root = directory.dir;
    try {
      const stat = await lstat(root);
      if (!stat.isDirectory()) {
        return err(appError('validation_failed', 'Pack path is not a directory', { dir: root }));
      }
    } catch (cause) {
      if (directory.optional === true) {
        return ok(null);
      }
      return err(appError('not_found', 'Pack directory does not exist', { dir: root }, cause));
    }

    const issues: PackIssue[] = [];
    const manifestFiles: RawFile[] = [];
    await collectFiles(root, PACK_MANIFEST_FILE, manifestFiles, issues);
    const manifestFile = manifestFiles[0];
    if (manifestFile === undefined) {
      return err(
        appError('validation_failed', 'Pack manifest could not be read', { dir: root, issues }),
      );
    }
    const manifestParsed = parseSafeYaml(manifestFile.bytes.toString('utf8'));
    if (!manifestParsed.ok) {
      issues.push({
        path: PACK_MANIFEST_FILE,
        jsonPath: '',
        message: manifestParsed.error.message,
      });
      return err(appError('validation_failed', 'Pack manifest is invalid', { dir: root, issues }));
    }
    const manifestChecked = validateById(PACK_MANIFEST_SCHEMA_ID, manifestParsed.value);
    if (!manifestChecked.ok) {
      for (const detail of issueDetails(manifestChecked.error)) {
        issues.push({ path: PACK_MANIFEST_FILE, jsonPath: detail.path, message: detail.message });
      }
      return err(appError('validation_failed', 'Pack manifest is invalid', { dir: root, issues }));
    }
    const contents = (manifestChecked.value as { spec: { contents: readonly string[] } }).spec
      .contents;

    const raw: RawFile[] = [];
    for (const entry of contents) {
      if (!KNOWN_CONTENT_KINDS.has(contentKindOf(entry))) {
        issues.push({
          path: PACK_MANIFEST_FILE,
          jsonPath: '/spec/contents',
          message: `unknown-key: content kind ${JSON.stringify(entry)} is not recognised`,
        });
        continue;
      }
      await collectFiles(root, entry, raw, issues);
    }

    const unique = new Map<string, RawFile>();
    for (const file of raw) {
      unique.set(file.path, file);
    }
    const files = [...unique.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    const parsed = new Map<string, unknown>();
    for (const file of files) {
      parsed.set(file.path, parseContent(file, issues));
    }
    checkPackages(files, parsed, this.#options, issues);

    if (issues.length > 0) {
      return err(appError('validation_failed', 'Pack content is invalid', { dir: root, issues }));
    }

    const fileHashes = files.map((file) => ({ path: file.path, sha256: hashBytes(file.bytes) }));
    const hashLines = [
      ...fileHashes,
      { path: PACK_MANIFEST_FILE, sha256: hashBytes(manifestFile.bytes) },
    ]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((entry) => `${entry.path}\0${entry.sha256}\n`)
      .join('');
    const contentHash = hashBytes(hashLines);

    return ok({
      layer: directory.layer,
      manifestRaw: manifestParsed.value,
      files: files.map((file) => ({ path: file.path, data: parsed.get(file.path) })),
      declaredContentHash: contentHash,
      source: directory.source,
      trusted: directory.trusted,
      fileHashes,
      contentHash,
    });
  }
}
