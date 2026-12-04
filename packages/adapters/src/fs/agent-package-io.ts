// SPDX-License-Identifier: Apache-2.0
// Agent package reader and writer: reads folders and archives without executing or following
// anything, and installs immutable per-version trees with per-file hashes.

import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  AgentPackageReader,
  AgentPackageWriter,
  ExportArtifact,
  ExportMode,
  ImportAgentSource,
  ImportStaticFinding,
  PreparedImport,
} from '@ambrosio/app-blueprints';
import {
  appError,
  canonicalJson,
  err,
  hashPayload,
  ok,
  type AppError,
  type Clock,
  type Result,
} from '@ambrosio/kernel';
import {
  validateById,
  type BagLayer,
  type KnowledgeReference,
  type PackageManifestV2,
} from '@ambrosio/schemas';
import * as tar from 'tar';

import type { ScanManifest } from '../skill-gate/skillspector-rules-68.js';
import { scanTier1, type Tier1Options } from '../skill-gate/skillspector-tier1.js';

import { writeFileAtomic } from './atomic.js';
import { parseBagLayerText, readBagLayer } from './bag-io.js';
import { createArchive } from './archive.js';
import { hashBytes, parseSafeYaml } from './pack-loader.js';
import { resolveInside, safeSegment } from './safe-path.js';

export const AGENT_ARCHIVE_MAX_BYTES = 52_428_800;
export const AGENT_ARCHIVE_MAX_ENTRIES = 2_000;
export const AGENT_MANIFEST_FILE = 'ambrosio-package.yaml';
/** Per-file hash record stored beside every installed package; never part of the package tree. */
export const INSTALLED_HASHES_FILE = '.ambrosio-files.json';

const PACKAGES_DIR = 'packages';
const EXPORTS_DIR = 'exports';
const PRIVATE_DIR_MODE = 0o700;
const INSTALLED_FILE_MODE = 0o400;
const INSTALLED_DIR_MODE = 0o500;
const NAMESPACED_KEY = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const ARCHIVE_EXTENSIONS: readonly string[] = ['.tar', '.ambpack', '.tgz', '.tar.gz'];
const BAG_LAYER_FILES = {
  public: 'bag/public.jsonl',
  team: 'bag/team.jsonl',
  personal: 'bag/personal.jsonl',
} as const;

export type TreeFile = { readonly path: string; readonly content: string };

export type ParsedTree = Readonly<
  Record<
    string,
    { readonly content: string; readonly frontmatter?: Readonly<Record<string, unknown>> }
  >
>;

export type FileHash = { readonly path: string; readonly sha256: string };

export type PreparedImportDetail = PreparedImport & {
  readonly archiveSha256?: string;
  readonly fileHashes: readonly FileHash[];
  /** Manifest read from `ambrosio-package.yaml` when the package is already version 2. */
  readonly manifest?: PackageManifestV2;
  /** Manifest produced from a legacy folder; the original files stay byte-for-byte. */
  readonly upgradedManifest?: PackageManifestV2;
};

export type PromotionEvalLookup = (
  ctx: UseCaseContext,
  agentKey: string,
  agentVersion: string,
) => ReturnType<AgentPackageReader['promotionEvals']>;

export type FsAgentPackageReaderDeps = {
  /** Resolves `~/.ambrosio/workspaces/<slug>` for the request. */
  readonly workspaceRoot: (ctx: UseCaseContext) => Promise<Result<string, AppError>>;
  readonly upgradeLegacyManifest: (tree: ParsedTree) => Result<PackageManifestV2, AppError>;
  readonly lookupPromotionEvals: PromotionEvalLookup;
  readonly tier1?: Tier1Options;
};

function validationError(message: string, details?: Record<string, unknown>): AppError {
  return appError('validation_failed', message, details);
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function treeHashes(files: ReadonlyMap<string, Buffer>): FileHash[] {
  return [...files.entries()]
    .sort(([a], [b]) => byPath(a, b))
    .map(([filePath, bytes]) => ({ path: filePath, sha256: hashBytes(bytes) }));
}

/** Content hash over sorted `path\0sha256\n` lines. */
export function contentHashOf(hashes: readonly FileHash[]): string {
  const lines = [...hashes]
    .sort((a, b) => byPath(a.path, b.path))
    .map((entry) => `${entry.path}\0${entry.sha256}\n`)
    .join('');
  return hashBytes(lines);
}

function normaliseRelative(raw: string): Result<string, AppError> {
  const slashed = raw.replace(/^\.\//, '');
  if (
    slashed.length === 0 ||
    slashed.startsWith('/') ||
    /^[A-Za-z]:/.test(slashed) ||
    slashed.includes('\\') ||
    slashed.includes('\0')
  ) {
    return err(validationError('Package path must be relative', { path: raw }));
  }
  const segments = slashed.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    return err(validationError('Package path must not contain traversal segments', { path: raw }));
  }
  return ok(segments.join('/'));
}

function decodeFrontmatter(
  file: string,
  text: string,
): Result<Readonly<Record<string, unknown>> | undefined, AppError> {
  if (!text.startsWith('---\n')) {
    return ok(undefined);
  }
  const end = text.indexOf('\n---', 4);
  if (end === -1) {
    return err(validationError('SKILL.md frontmatter is not closed', { path: file }));
  }
  const parsed = parseSafeYaml(text.slice(4, end));
  if (!parsed.ok) {
    return err(validationError('SKILL.md frontmatter is invalid', { path: file }));
  }
  if (parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return err(validationError('SKILL.md frontmatter must be a mapping', { path: file }));
  }
  return ok(parsed.value as Record<string, unknown>);
}

function buildTree(files: ReadonlyMap<string, Buffer>): Result<ParsedTree, AppError> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const tree: Record<string, { content: string; frontmatter?: Readonly<Record<string, unknown>> }> =
    {};
  for (const [filePath, bytes] of [...files.entries()].sort(([a], [b]) => byPath(a, b))) {
    let content: string;
    try {
      content = decoder.decode(bytes);
    } catch {
      return err(validationError('Package files must be UTF-8 text', { path: filePath }));
    }
    if (content.includes('\0')) {
      return err(validationError('Package files must be text', { path: filePath }));
    }
    if (path.posix.basename(filePath) === 'SKILL.md') {
      const frontmatter = decodeFrontmatter(filePath, content);
      if (!frontmatter.ok) {
        return frontmatter;
      }
      tree[filePath] =
        frontmatter.value === undefined ? { content } : { content, frontmatter: frontmatter.value };
    } else {
      tree[filePath] = { content };
    }
  }
  return ok(tree);
}

async function readDirectoryFiles(root: string): Promise<Result<Map<string, Buffer>, AppError>> {
  const files = new Map<string, Buffer>();
  let total = 0;
  let count = 0;
  async function walk(relative: string): Promise<AppError | null> {
    const absolute = relative === '' ? root : path.join(root, relative);
    const names = (await readdir(absolute)).sort();
    for (const name of names) {
      const child = relative === '' ? name : `${relative}/${name}`;
      const info = await lstat(path.join(root, child));
      if (info.isSymbolicLink()) {
        return validationError('Symbolic links are not allowed in packages', { path: child });
      }
      if (info.isDirectory()) {
        const failure = await walk(child);
        if (failure !== null) {
          return failure;
        }
        continue;
      }
      if (!info.isFile()) {
        return validationError('Only regular files are allowed in packages', { path: child });
      }
      count += 1;
      total += info.size;
      if (count > AGENT_ARCHIVE_MAX_ENTRIES || total > AGENT_ARCHIVE_MAX_BYTES) {
        return validationError('Package exceeds the size or entry limit');
      }
      files.set(child, await readFile(path.join(root, child)));
    }
    return null;
  }
  try {
    const failure = await walk('');
    if (failure !== null) {
      return err(failure);
    }
    return ok(files);
  } catch (cause) {
    return err(appError('unavailable', 'Could not read package folder', undefined, cause));
  }
}

async function readArchiveFiles(file: string): Promise<Result<Map<string, Buffer>, AppError>> {
  if (!ARCHIVE_EXTENSIONS.some((extension) => file.endsWith(extension))) {
    return err(validationError('Archive must be a .tar, .tar.gz, .tgz or .ambpack file'));
  }
  const files = new Map<string, Buffer>();
  let failure: AppError | null = null;
  let count = 0;
  let total = 0;
  try {
    await tar.t({
      file,
      preservePaths: true,
      onReadEntry(entry) {
        const fail = (error: AppError): void => {
          failure ??= error;
          entry.resume();
        };
        if (failure !== null) {
          entry.resume();
          return;
        }
        count += 1;
        if (count > AGENT_ARCHIVE_MAX_ENTRIES) {
          fail(validationError('Archive has too many entries'));
          return;
        }
        const normalised = normaliseRelative(entry.path);
        if (!normalised.ok) {
          fail(normalised.error);
          return;
        }
        if (entry.type === 'Directory') {
          entry.resume();
          return;
        }
        if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'ContiguousFile') {
          fail(
            validationError('Archive entries must be regular files', {
              path: entry.path,
              type: entry.type,
            }),
          );
          return;
        }
        if (files.has(normalised.value)) {
          fail(validationError('Archive contains duplicate paths', { path: normalised.value }));
          return;
        }
        const chunks: Buffer[] = [];
        entry.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > AGENT_ARCHIVE_MAX_BYTES) {
            failure ??= validationError('Archive content exceeds the size limit');
            return;
          }
          chunks.push(chunk);
        });
        entry.on('end', () => {
          files.set(normalised.value, Buffer.concat(chunks));
        });
      },
    });
  } catch {
    return err(validationError('Archive could not be read'));
  }
  if (failure !== null) {
    return err(failure);
  }
  const archiveManifest = files.get('manifest.json');
  if (archiveManifest !== undefined) {
    const verified = verifyArchiveManifest(files, archiveManifest);
    if (!verified.ok) {
      return verified;
    }
    files.delete('manifest.json');
  }
  return ok(unwrapSingleRoot(files));
}

function verifyArchiveManifest(
  files: ReadonlyMap<string, Buffer>,
  manifestBytes: Buffer,
): Result<void, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return ok(undefined);
  }
  const record = parsed as { formatVersion?: unknown; entries?: unknown };
  if (typeof record.formatVersion !== 'number' || !Array.isArray(record.entries)) {
    return ok(undefined);
  }
  for (const item of record.entries as unknown[]) {
    const entry = item as { path?: unknown; contentHash?: unknown };
    if (typeof entry.path !== 'string' || typeof entry.contentHash !== 'string') {
      return err(validationError('Archive manifest entry is malformed'));
    }
    const bytes = files.get(entry.path);
    if (bytes === undefined || hashBytes(bytes) !== entry.contentHash) {
      return err(
        validationError('Archive entry does not match its manifest hash', { path: entry.path }),
      );
    }
  }
  return ok(undefined);
}

function unwrapSingleRoot(files: Map<string, Buffer>): Map<string, Buffer> {
  if (files.has(AGENT_MANIFEST_FILE) || files.has('agent.yaml')) {
    return files;
  }
  const roots = new Set([...files.keys()].map((key) => key.split('/')[0] ?? ''));
  const only = [...roots][0];
  if (
    roots.size !== 1 ||
    only === undefined ||
    [...files.keys()].some((key) => !key.includes('/'))
  ) {
    return files;
  }
  const stripped = new Map<string, Buffer>();
  for (const [key, bytes] of files.entries()) {
    stripped.set(key.slice(only.length + 1), bytes);
  }
  return stripped;
}

function installedDirectory(
  workspaceRoot: string,
  key: string,
  version: string,
): Result<string, AppError> {
  if (!NAMESPACED_KEY.test(key)) {
    return err(validationError('Package key is not a valid namespaced key', { key }));
  }
  const segments: string[] = [];
  for (const segment of [...key.split('/'), version]) {
    const safe = safeSegment(segment);
    if (!safe.ok) {
      return safe;
    }
    segments.push(safe.value);
  }
  return ok(path.join(workspaceRoot, PACKAGES_DIR, ...segments));
}

function classify(
  files: ReadonlyMap<string, Buffer>,
  tree: ParsedTree,
  deps: FsAgentPackageReaderDeps,
): Result<
  { format: PreparedImport['format']; manifest?: PackageManifestV2; upgraded?: PackageManifestV2 },
  AppError
> {
  const manifestBytes = files.get(AGENT_MANIFEST_FILE);
  if (manifestBytes !== undefined) {
    const parsed = parseSafeYaml(manifestBytes.toString('utf8'));
    if (!parsed.ok) {
      return parsed;
    }
    const checked = validateById('ambrosio.package-manifest@2', parsed.value);
    if (!checked.ok) {
      return checked;
    }
    return ok({ format: 'ambrosio-package', manifest: checked.value as PackageManifestV2 });
  }
  if (files.has('agent.yaml') && files.has('blueprint.yaml')) {
    const upgraded = deps.upgradeLegacyManifest(tree);
    if (!upgraded.ok) {
      return upgraded;
    }
    return ok({ format: 'draft', upgraded: upgraded.value });
  }
  return ok({ format: 'draft' });
}

const FINDING_KIND_BY_CATEGORY: Readonly<Record<string, ImportStaticFinding['kind']>> = {
  'hidden-unicode': 'hidden_directive',
  'hidden-markup': 'hidden_directive',
  'prompt-injection': 'agent_directed',
  'remote-code-download': 'remote_fetch',
  'data-exfiltration': 'remote_fetch',
  'supply-chain': 'remote_fetch',
  'undeclared-network': 'network_target',
};

const SCRIPT_PATH = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1)$/;

export class FsAgentPackageReader implements AgentPackageReader {
  readonly #deps: FsAgentPackageReaderDeps;

  constructor(deps: FsAgentPackageReaderDeps) {
    this.#deps = deps;
  }

  async prepareImport(
    _ctx: UseCaseContext,
    source: ImportAgentSource,
  ): Promise<Result<PreparedImportDetail, AppError>> {
    switch (source.kind) {
      case 'folder': {
        if (!path.isAbsolute(source.path)) {
          return err(validationError('Import folder must be an absolute path'));
        }
        try {
          const info = await lstat(source.path);
          if (info.isSymbolicLink() || !info.isDirectory()) {
            return err(validationError('Import source must be a real directory'));
          }
        } catch (cause) {
          return err(appError('not_found', 'Import folder does not exist', undefined, cause));
        }
        const files = await readDirectoryFiles(source.path);
        if (!files.ok) {
          return files;
        }
        return this.#prepare(files.value, { kind: 'local' });
      }
      case 'archive': {
        if (!path.isAbsolute(source.path)) {
          return err(validationError('Import archive must be an absolute path'));
        }
        let size: number;
        try {
          size = (await stat(source.path)).size;
        } catch (cause) {
          return err(appError('not_found', 'Import archive does not exist', undefined, cause));
        }
        if (size > AGENT_ARCHIVE_MAX_BYTES) {
          return err(validationError('Archive exceeds the size limit'));
        }
        const bytes = await readFile(source.path);
        const archiveSha256 = hashBytes(bytes);
        const expected = source.sha256.startsWith('sha256:')
          ? source.sha256
          : `sha256:${source.sha256}`;
        if (archiveSha256 !== expected) {
          return err(validationError('Archive hash does not match the declared hash'));
        }
        const files = await readArchiveFiles(source.path);
        if (!files.ok) {
          return files;
        }
        return this.#prepare(
          files.value,
          { kind: 'local', contentHash: archiveSha256 },
          archiveSha256,
        );
      }
      case 'git':
      case 'catalogue':
        return err(
          appError('unsupported', 'This source is fetched by its own adapter before import', {
            kind: source.kind,
          }),
        );
    }
  }

  #prepare(
    files: ReadonlyMap<string, Buffer>,
    domainSource: PreparedImport['domainSource'],
    archiveSha256?: string,
  ): Result<PreparedImportDetail, AppError> {
    const tree = buildTree(files);
    if (!tree.ok) {
      return tree;
    }
    const classified = classify(files, tree.value, this.#deps);
    if (!classified.ok) {
      return classified;
    }
    const detail: PreparedImportDetail = {
      tree: tree.value,
      domainSource,
      format: classified.value.format,
      fileHashes: treeHashes(files),
      ...(archiveSha256 === undefined ? {} : { archiveSha256 }),
      ...(classified.value.manifest === undefined ? {} : { manifest: classified.value.manifest }),
      ...(classified.value.upgraded === undefined
        ? {}
        : { upgradedManifest: classified.value.upgraded }),
    };
    return ok(detail);
  }

  async loadPackageFiles(
    ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly TreeFile[], AppError>> {
    const root = await this.#deps.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const dir = installedDirectory(root.value, agentKey, version);
    if (!dir.ok) {
      return dir;
    }
    return readInstalledFiles(dir.value);
  }

  promotionEvals(
    ctx: UseCaseContext,
    agentKey: string,
    agentVersion: string,
  ): ReturnType<AgentPackageReader['promotionEvals']> {
    return this.#deps.lookupPromotionEvals(ctx, agentKey, agentVersion);
  }

  async listBagReferences(
    ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly KnowledgeReference[], AppError>> {
    const root = await this.#deps.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const dir = installedDirectory(root.value, agentKey, version);
    if (!dir.ok) {
      return dir;
    }
    const references: KnowledgeReference[] = [];
    for (const layer of ['public', 'team', 'personal'] as const) {
      const file = path.join(dir.value, BAG_LAYER_FILES[layer]);
      try {
        await lstat(file);
      } catch {
        continue;
      }
      const read = await readBagLayer(file, layer);
      if (!read.ok) {
        return read;
      }
      references.push(...read.value);
    }
    return ok(references);
  }

  async scanPackage(
    tree: PreparedImport['tree'],
  ): Promise<Result<readonly ImportStaticFinding[], AppError>> {
    const files = new Map<string, Buffer>();
    for (const [filePath, file] of Object.entries(tree)) {
      files.set(filePath, Buffer.from(file.content, 'utf8'));
    }
    let manifest: ScanManifest = { requiredPorts: [], storageScope: 'brain' };
    const classified = classify(files, tree, this.#deps);
    if (!classified.ok) {
      return classified;
    }
    const known = classified.value.manifest ?? classified.value.upgraded;
    if (known !== undefined) {
      manifest = known;
    }
    const report = await scanTier1(tree, manifest, this.#deps.tier1);
    if (!report.ok) {
      return report;
    }
    if (report.value.status === 'blocked' && report.value.blockedReasons.length > 0) {
      return err(
        appError('unavailable', 'Static scan could not complete', {
          reasons: report.value.blockedReasons,
        }),
      );
    }
    const findings: ImportStaticFinding[] = [];
    for (const result of report.value.findings) {
      const category = result.ruleId.split('/')[0] ?? '';
      findings.push({
        kind: FINDING_KIND_BY_CATEGORY[category] ?? 'script',
        detail: `${result.ruleId} ${result.path}:${result.line} ${result.message}`,
      });
    }
    for (const filePath of Object.keys(tree).sort(byPath)) {
      if (SCRIPT_PATH.test(filePath)) {
        findings.push({ kind: 'script', detail: filePath });
      }
    }
    return ok(findings);
  }
}

async function readInstalledFiles(dir: string): Promise<Result<readonly TreeFile[], AppError>> {
  let recorded: unknown;
  try {
    recorded = JSON.parse(await readFile(path.join(dir, INSTALLED_HASHES_FILE), 'utf8'));
  } catch (cause) {
    return err(appError('not_found', 'Installed package not found', undefined, cause));
  }
  const entries = (recorded as { files?: unknown }).files;
  if (!Array.isArray(entries)) {
    return err(appError('invariant_violated', 'Installed package hash record is malformed'));
  }
  const files: TreeFile[] = [];
  for (const item of entries as readonly FileHash[]) {
    const resolved = await resolveInside(dir, item.path);
    if (!resolved.ok) {
      return resolved;
    }
    const bytes = await readFile(resolved.value);
    if (hashBytes(bytes) !== item.sha256) {
      return err(
        appError('invariant_violated', 'Installed package file was modified', { path: item.path }),
      );
    }
    files.push({ path: item.path, content: bytes.toString('utf8') });
  }
  return ok(files);
}

export type InstallPackageInput = {
  readonly key: string;
  readonly version: string;
  readonly files: readonly TreeFile[];
};

export type InstalledPackage = {
  readonly path: string;
  readonly fileHashes: readonly FileHash[];
  readonly contentHash: string;
};

export type FsAgentPackageWriterDeps = {
  readonly workspaceRoot: (ctx: UseCaseContext) => Promise<Result<string, AppError>>;
  readonly clock: Clock;
  /** Catalogue the proposal is addressed to; the pull request itself is another adapter's job. */
  readonly catalogueUrl: string;
};

async function chmodTree(root: string, mode: number, includeRoot: boolean): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await chmodTree(child, mode, true);
    }
  }
  if (includeRoot) {
    await chmod(root, mode);
  }
}

async function makeWritable(root: string): Promise<void> {
  try {
    await chmod(root, PRIVATE_DIR_MODE);
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(root, entry.name);
      if (entry.isDirectory()) {
        await makeWritable(child);
      } else {
        await chmod(child, 0o600);
      }
    }
  } catch {
    return;
  }
}

async function ensurePrivateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await chmod(dir, PRIVATE_DIR_MODE);
}

async function writeTreeFiles(
  root: string,
  files: readonly TreeFile[],
): Promise<Result<void, AppError>> {
  const seen = new Set<string>();
  for (const file of files) {
    const normalised = normaliseRelative(file.path);
    if (!normalised.ok) {
      return normalised;
    }
    if (seen.has(normalised.value)) {
      return err(validationError('Package contains duplicate paths', { path: normalised.value }));
    }
    seen.add(normalised.value);
    const resolved = await resolveInside(root, normalised.value);
    if (!resolved.ok) {
      return resolved;
    }
    await mkdir(path.dirname(resolved.value), { recursive: true, mode: PRIVATE_DIR_MODE });
    const written = await writeFileAtomic(resolved.value, file.content, { mode: 0o600 });
    if (!written.ok) {
      return written;
    }
  }
  return ok(undefined);
}

export class FsAgentPackageWriter implements AgentPackageWriter {
  readonly #deps: FsAgentPackageWriterDeps;

  constructor(deps: FsAgentPackageWriterDeps) {
    this.#deps = deps;
  }

  /** Installs one immutable version; an existing key and version fails with `conflict`. */
  async install(
    ctx: UseCaseContext,
    input: InstallPackageInput,
  ): Promise<Result<InstalledPackage, AppError>> {
    const root = await this.#deps.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const target = installedDirectory(root.value, input.key, input.version);
    if (!target.ok) {
      return target;
    }
    for (const file of input.files) {
      if (file.path === INSTALLED_HASHES_FILE) {
        return err(validationError('Package uses a reserved file name', { path: file.path }));
      }
    }
    try {
      await lstat(target.value);
      return err(
        appError('conflict', 'Package version is already installed', {
          key: input.key,
          version: input.version,
        }),
      );
    } catch {
      // not installed yet
    }
    const packagesRoot = path.join(root.value, PACKAGES_DIR);
    await ensurePrivateDirectory(packagesRoot);
    const staging = await mkdtemp(path.join(packagesRoot, '.staging-'));
    const content = path.join(staging, 'content');
    try {
      await mkdir(content, { mode: PRIVATE_DIR_MODE });
      const written = await writeTreeFiles(content, input.files);
      if (!written.ok) {
        return written;
      }
      const hashes = treeHashes(
        new Map(
          input.files.map((file) => [
            file.path.replace(/^\.\//, ''),
            Buffer.from(file.content, 'utf8'),
          ]),
        ),
      );
      const recordWritten = await writeFileAtomic(
        path.join(content, INSTALLED_HASHES_FILE),
        `${canonicalJson({ files: hashes })}\n`,
        { mode: 0o600 },
      );
      if (!recordWritten.ok) {
        return recordWritten;
      }
      await chmodFiles(content, INSTALLED_FILE_MODE);
      await chmodTree(content, INSTALLED_DIR_MODE, false);
      await mkdir(path.dirname(target.value), { recursive: true, mode: PRIVATE_DIR_MODE });
      try {
        await rename(content, target.value);
      } catch (cause) {
        const code = (cause as { code?: unknown }).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') {
          return err(appError('conflict', 'Package version is already installed'));
        }
        return err(appError('unavailable', 'Could not install package', undefined, cause));
      }
      await chmod(target.value, INSTALLED_DIR_MODE);
      return ok({ path: target.value, fileHashes: hashes, contentHash: contentHashOf(hashes) });
    } finally {
      await makeWritable(staging);
      await rm(staging, { recursive: true, force: true });
    }
  }

  async writeExport(
    ctx: UseCaseContext,
    agentKey: string,
    mode: ExportMode,
    tree: PreparedImport['tree'],
  ): Promise<Result<ExportArtifact, AppError>> {
    if (!NAMESPACED_KEY.test(agentKey)) {
      return err(validationError('Agent key is not a valid namespaced key', { key: agentKey }));
    }
    const root = await this.#deps.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const allowedBag = exportBagFiles(mode);
    const exported: Record<
      string,
      { content: string; frontmatter?: Readonly<Record<string, unknown>> }
    > = {};
    for (const [filePath, file] of Object.entries(tree).sort(([a], [b]) => byPath(a, b))) {
      if (filePath.startsWith('bag/') && !allowedBag.includes(filePath)) {
        continue;
      }
      const normalised = normaliseRelative(filePath);
      if (!normalised.ok) {
        return normalised;
      }
      if (filePath.startsWith('bag/')) {
        const layer = bagLayerOfPath(filePath);
        if (layer === null) {
          return err(validationError('Bag file path is not a known layer', { path: filePath }));
        }
        const parsed = parseBagLayerText(filePath, layer, file.content, { target: 'export' });
        if (!parsed.ok) {
          return parsed;
        }
        const canonical = writeBagLayerToString(layer, parsed.value);
        if (!canonical.ok) {
          return canonical;
        }
        exported[normalised.value] = { ...file, content: canonical.value };
      } else {
        exported[normalised.value] = file;
      }
    }
    const exportsRoot = path.join(root.value, EXPORTS_DIR);
    await ensurePrivateDirectory(exportsRoot);
    const staging = await mkdtemp(path.join(exportsRoot, '.stage-'));
    try {
      const paths = Object.keys(exported);
      const written = await writeTreeFiles(
        staging,
        paths.map((filePath) => ({ path: filePath, content: exported[filePath]?.content ?? '' })),
      );
      if (!written.ok) {
        return written;
      }
      const outFile = path.join(
        exportsRoot,
        `${agentKey.replace(/\//g, '--')}-${mode.replace(/\+/g, '-')}.ambpack`,
      );
      const archived = await createArchive({
        sourceRoot: staging,
        entries: paths,
        outFile,
        clock: this.#deps.clock,
      });
      if (!archived.ok) {
        return archived;
      }
      const hashes = archived.value.entries.map((entry) => ({
        path: entry.path,
        sha256: entry.contentHash,
      }));
      return ok({ path: outFile, contentHash: contentHashOf(hashes), tree: exported });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async writeProposePr(
    ctx: UseCaseContext,
    input: {
      readonly agentKey: string;
      readonly cardMarkdown: string;
      readonly packageTree: PreparedImport['tree'];
    },
  ): Promise<Result<{ readonly payloadHash: string; readonly catalogueUrl: string }, AppError>> {
    if (!NAMESPACED_KEY.test(input.agentKey)) {
      return err(
        validationError('Agent key is not a valid namespaced key', { key: input.agentKey }),
      );
    }
    const root = await this.#deps.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const proposalBag = exportBagFiles('skill+public');
    const files: TreeFile[] = [];
    for (const [filePath, file] of Object.entries(input.packageTree).sort(([a], [b]) =>
      byPath(a, b),
    )) {
      if (filePath.startsWith('bag/') && !proposalBag.includes(filePath)) {
        continue;
      }
      let content = file.content;
      if (filePath.startsWith('bag/')) {
        const layer = bagLayerOfPath(filePath);
        if (layer === null) {
          return err(validationError('Bag file path is not a known layer', { path: filePath }));
        }
        const parsed = parseBagLayerText(filePath, layer, content, { target: 'export' });
        if (!parsed.ok) {
          return parsed;
        }
        const canonical = writeBagLayerToString(layer, parsed.value);
        if (!canonical.ok) {
          return canonical;
        }
        content = canonical.value;
      }
      files.push({ path: filePath, content });
    }
    const payloadHash = hashPayload({
      agentKey: input.agentKey,
      card: input.cardMarkdown,
      files: files.map((file) => ({ path: file.path, sha256: hashBytes(file.content) })),
    });
    const dir = path.join(
      root.value,
      EXPORTS_DIR,
      'proposals',
      payloadHash.slice('sha256:'.length, 'sha256:'.length + 16),
    );
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const written = await writeTreeFiles(path.join(dir), [
      ...files.map((file) => ({ path: `package/${file.path}`, content: file.content })),
      { path: 'CARD.md', content: input.cardMarkdown },
    ]);
    if (!written.ok) {
      return written;
    }
    return ok({ payloadHash, catalogueUrl: this.#deps.catalogueUrl });
  }
}

async function chmodFiles(root: string, mode: number): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await chmodFiles(child, mode);
    } else {
      await chmod(child, mode);
    }
  }
}

function exportBagFiles(mode: ExportMode): readonly string[] {
  switch (mode) {
    case 'skill':
      return [];
    case 'skill+team':
      return [BAG_LAYER_FILES.public, BAG_LAYER_FILES.team];
    case 'skill+public':
      return [BAG_LAYER_FILES.public];
  }
}

function bagLayerOfPath(filePath: string): BagLayer | null {
  if (filePath === BAG_LAYER_FILES.public) {
    return 'public';
  }
  if (filePath === BAG_LAYER_FILES.team) {
    return 'team';
  }
  if (filePath === BAG_LAYER_FILES.personal) {
    return 'personal';
  }
  return null;
}

function writeBagLayerToString(
  layer: BagLayer,
  references: readonly KnowledgeReference[],
): Result<string> {
  const sorted = [...references].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  return ok(sorted.map((reference) => `${canonicalJson(reference)}\n`).join(''));
}
