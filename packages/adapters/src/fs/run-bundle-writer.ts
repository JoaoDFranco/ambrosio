// SPDX-License-Identifier: Apache-2.0
// Writes a compiled run bundle under the workspace run directory, outside every git worktree,
// verifies hashes and seals the files read-only. Seals are tamper-evident, not tamper-proof: a
// process running as the same user can change modes back, which the cage detects by hashing.

import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type {
  CompiledRunBundle,
  RunBundleFile,
  RunBundleReceipt,
  RunBundleWriter,
} from '@ambrosio/app-work';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { buildContentHash, validateCredentialFree } from '@ambrosio/renderers';
import { FORBIDDEN_CLI_FLAGS, ToolPolicy, withMandatoryDenials } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import { runHardenedGit, type HardenedGitResult } from '../git/hardened-git-runner.js';

import { writeFileAtomic } from './atomic.js';
import { resolveInside, safeSegment } from './safe-path.js';

/** Ended run directories older than this are removed by {@link pruneRunDirectories}. */
export const RUN_DIR_RETENTION_DAYS = 14 as const;

const MILLIS_PER_DAY = 86_400_000;

const DIR_WRITE_MODE = 0o700;
const DIR_SEALED_MODE = 0o555;
const FILE_SEALED_MODE = 0o444;
const FILE_WRITE_MODE = 0o600;

/** Directories the cage and the harness fill after the bundle is sealed. */
export const RUN_WORK_DIRS = ['shims', 'home', 'logs', 'scratch'] as const;

const STEP_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MAPPED_ROOT_CONTAINERS = new Set(['context', 'steps']);

/** `<workspaceRoot>/runs/<runId>`. */
export function runDirFor(workspaceRoot: string, runId: string): string {
  return path.join(workspaceRoot, 'runs', runId);
}

function forbiddenPath(bundlePath: string): Result<string> {
  return err(
    appError('forbidden', 'The bundle path is not one the run directory accepts', {
      path: bundlePath,
    }),
  );
}

function validSegments(segments: readonly string[]): boolean {
  return segments.length > 0 && segments.every((segment) => safeSegment(segment).ok);
}

/**
 * Maps a path of the compiled bundle to its place in the run directory. Only run-wide files, the
 * context of a step and the tool policy of a step are accepted; the shim, hook, home, log and
 * scratch paths, `current-step` and every other path belong to the cage and the run service.
 */
export function RUN_DIR_PATH_MAP(runDir: string, bundlePath: string): Result<string> {
  if (bundlePath.includes('\0') || bundlePath.includes('\\') || bundlePath.startsWith('/')) {
    return forbiddenPath(bundlePath);
  }
  const segments = bundlePath.split('/');
  const target = (relative: readonly string[]): Result<string> =>
    validSegments(relative) ? ok(path.join(runDir, ...relative)) : forbiddenPath(bundlePath);
  const [first, second, third, ...rest] = segments;
  if (first === '.ambrosio') {
    if (segments.length === 2 && second === 'run-marker.json') {
      return target(['run-marker.json']);
    }
    if (second === 'context' && third !== undefined && STEP_ID_PATTERN.test(third)) {
      return rest.length > 0 ? target(['context', third, ...rest]) : forbiddenPath(bundlePath);
    }
    if (
      second === 'steps' &&
      third !== undefined &&
      STEP_ID_PATTERN.test(third) &&
      rest.length === 1 &&
      rest[0] === 'tool-policy.json'
    ) {
      return target(['steps', third, 'tool-policy.json']);
    }
    return forbiddenPath(bundlePath);
  }
  if (bundlePath === '.cursor/hooks.json') {
    return target(['harness-mount', 'cursor', 'hooks.json']);
  }
  if (bundlePath === 'mcp.json') {
    return target(['mcp.json']);
  }
  if (first === 'harness-mount' && segments.length >= 3) {
    return target(segments);
  }
  return forbiddenPath(bundlePath);
}

type MappedFile = {
  readonly file: RunBundleFile;
  readonly relative: string;
  readonly content: string;
};

function fileHash(content: string): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}`;
}

function invariant(message: string, details?: Readonly<Record<string, unknown>>): Result<never> {
  return err(appError('invariant_violated', message, details));
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw cause;
  }
}

/** Every regular file below `dir` as `/`-separated paths relative to `dir`; links are an error. */
async function listFiles(dir: string, prefix = ''): Promise<readonly string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      throw new Error(`symbolic link at ${relative}`);
    }
    if (entry.isDirectory()) {
      found.push(...(await listFiles(path.join(dir, entry.name), relative)));
    } else {
      found.push(relative);
    }
  }
  return found;
}

export type FsRunBundleWriterOptions = {
  /** The Ambrosio home; run directories must lie under `<home>/workspaces/<slug>/runs/`. */
  readonly home: string;
  readonly git?: typeof runHardenedGit;
};

type GitProbe = (input: {
  readonly cwd: string;
  readonly args: readonly string[];
}) => Promise<Result<HardenedGitResult>>;

async function nearestExistingAncestor(target: string): Promise<string> {
  let current = target;
  for (;;) {
    if ((await lstatOrNull(current)) !== null) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

/** Fails closed: only a clear "not a git repository" answer lets the write continue. */
async function ensureOutsideGitWorkTree(probe: GitProbe, runDir: string): Promise<Result<void>> {
  const ancestor = await nearestExistingAncestor(runDir);
  const probed = await probe({ cwd: ancestor, args: ['rev-parse', '--is-inside-work-tree'] });
  if (!probed.ok) {
    return err(
      appError('precondition_failed', 'The git probe for the run directory could not run', {
        reason: 'git_probe_unavailable',
      }),
    );
  }
  const { exitCode, stdout, stderr } = probed.value;
  if (exitCode === 0 && stdout.trim() === 'true') {
    return err(appError('forbidden', 'The run directory must not be inside a git working tree'));
  }
  if (exitCode === 128 && stderr.includes('not a git repository')) {
    return ok(undefined);
  }
  return err(
    appError(
      'precondition_failed',
      'The git probe for the run directory gave an unexpected answer',
      {
        reason: 'git_probe_unexpected',
        exitCode,
      },
    ),
  );
}

function validateToolPolicyFile(mapped: MappedFile): Result<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(mapped.content);
  } catch {
    return invariant('A tool policy is not valid JSON', { path: mapped.relative });
  }
  if (!Value.Check(ToolPolicy, parsed)) {
    return invariant('A tool policy does not match the tool policy schema', {
      path: mapped.relative,
    });
  }
  const stepId = mapped.relative.split('/')[1];
  if (parsed.stepId !== stepId) {
    return invariant('A tool policy names a different step than its directory', {
      path: mapped.relative,
    });
  }
  for (const flag of FORBIDDEN_CLI_FLAGS) {
    if (!parsed.forbiddenFlags.includes(flag)) {
      return invariant('A tool policy does not forbid a flag that widens MCP access', {
        path: mapped.relative,
        flag,
      });
    }
  }
  const strengthened = withMandatoryDenials(parsed);
  if (canonicalJson(strengthened) !== canonicalJson(parsed)) {
    return invariant('A tool policy is missing mandatory denials that the compiler must add', {
      path: mapped.relative,
    });
  }
  return ok(mapped.content);
}

async function chmodQuiet(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode);
  } catch (cause) {
    const code = errorCode(cause);
    if (code !== 'ENOENT') {
      throw cause;
    }
  }
}

/**
 * Seals the files of one `write` call read-only (`0444`) and the directories that hold them
 * `0555`, deepest first. The run directory root, `context/`, `steps/` and the working
 * directories stay writable so a later step and the cage can add their files.
 */
export async function sealRunBundle(
  runDir: string,
  relativePaths: readonly string[],
): Promise<Result<void>> {
  try {
    const directories = new Set<string>();
    for (const relative of relativePaths) {
      await chmod(path.join(runDir, relative), FILE_SEALED_MODE);
      const segments = relative.split('/').slice(0, -1);
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const prefix = segments.slice(0, depth);
        if (depth === 1 && MAPPED_ROOT_CONTAINERS.has(prefix[0] ?? '')) {
          continue;
        }
        directories.add(prefix.join('/'));
      }
    }
    const deepestFirst = [...directories].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const directory of deepestFirst) {
      await chmod(path.join(runDir, directory), DIR_SEALED_MODE);
    }
    return ok(undefined);
  } catch (cause) {
    return err(appError('unavailable', 'Could not seal the run bundle', undefined, cause));
  }
}

export class FsRunBundleWriter implements RunBundleWriter {
  private readonly home: string;
  private readonly git: typeof runHardenedGit;

  constructor(options: FsRunBundleWriterOptions) {
    this.home = options.home;
    this.git = options.git ?? runHardenedGit;
  }

  async write(runDir: string, bundle: CompiledRunBundle): Promise<Result<RunBundleReceipt>> {
    const lexical = this.lexicalRunDir(runDir);
    if (!lexical.ok) {
      return lexical;
    }
    const mapped = this.mapBundle(lexical.value.runDir, bundle);
    if (!mapped.ok) {
      return mapped;
    }
    const verified = this.verifyBundle(bundle, mapped.value);
    if (!verified.ok) {
      return verified;
    }
    const probed = await ensureOutsideGitWorkTree(
      (input) => this.git({ cwd: input.cwd, args: input.args }),
      lexical.value.runDir,
    );
    if (!probed.ok) {
      return probed;
    }

    try {
      await mkdir(lexical.value.runsRoot, { recursive: true, mode: DIR_WRITE_MODE });
      const located = await resolveInside(
        path.join(this.home, 'workspaces'),
        lexical.value.relative,
      );
      if (!located.ok) {
        return located;
      }
      const resolvedRunDir = located.value;
      const toWrite = await this.checkExisting(resolvedRunDir, verified.value);
      if (!toWrite.ok) {
        return toWrite;
      }
      const written = await this.writeFiles(resolvedRunDir, toWrite.value);
      if (!written.ok) {
        return written;
      }
      await this.createWorkDirs(resolvedRunDir);
      const relativePaths = verified.value.map((entry) => entry.relative);
      const sealed = await sealRunBundle(resolvedRunDir, relativePaths);
      if (!sealed.ok) {
        return sealed;
      }
      return ok({
        runDir: resolvedRunDir,
        contentHash: bundle.contentHash,
        paths: [...relativePaths].sort(),
      });
    } catch (cause) {
      return err(appError('unavailable', 'Could not write the run bundle', undefined, cause));
    }
  }

  private lexicalRunDir(
    runDir: string,
  ): Result<{ readonly runDir: string; readonly runsRoot: string; readonly relative: string }> {
    if (!path.isAbsolute(runDir) || runDir.includes('\0')) {
      return err(appError('validation_failed', 'The run directory must be an absolute path'));
    }
    const workspaces = path.join(this.home, 'workspaces');
    const resolved = path.resolve(runDir);
    const relative = path.relative(workspaces, resolved);
    const segments = relative.split(path.sep);
    if (
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      segments.length !== 3 ||
      segments[1] !== 'runs' ||
      !validSegments(segments)
    ) {
      return err(
        appError('forbidden', 'The run directory must be <home>/workspaces/<slug>/runs/<runId>'),
      );
    }
    return ok({
      runDir: resolved,
      runsRoot: path.join(workspaces, segments[0] ?? '', 'runs'),
      relative,
    });
  }

  private mapBundle(runDir: string, bundle: CompiledRunBundle): Result<readonly MappedFile[]> {
    const mapped: MappedFile[] = [];
    const seen = new Set<string>();
    for (const file of bundle.files) {
      const target = RUN_DIR_PATH_MAP(runDir, file.path);
      if (!target.ok) {
        return target;
      }
      if (seen.has(target.value)) {
        return err(appError('validation_failed', 'The bundle lists one path twice'));
      }
      seen.add(target.value);
      mapped.push({
        file,
        relative: path.relative(runDir, target.value).split(path.sep).join('/'),
        content: file.content,
      });
    }
    return ok(mapped);
  }

  private verifyBundle(
    bundle: CompiledRunBundle,
    mapped: readonly MappedFile[],
  ): Result<readonly MappedFile[]> {
    for (const entry of mapped) {
      if (fileHash(entry.file.content) !== entry.file.sha256) {
        return invariant('Bundle content does not match its pinned hash', {
          path: entry.file.path,
        });
      }
    }
    const expected = buildContentHash(
      bundle.files.map((file) => ({ path: file.path, sha256: file.sha256, content: file.content })),
    );
    if (expected !== bundle.contentHash) {
      return invariant('The bundle content hash does not match its files');
    }
    const result: MappedFile[] = [];
    for (const entry of mapped) {
      if (entry.relative.startsWith('steps/')) {
        const policy = validateToolPolicyFile(entry);
        if (!policy.ok) {
          return policy;
        }
        result.push({ ...entry, content: policy.value });
      } else {
        if (entry.relative === 'mcp.json' && !validateCredentialFree([entry.file]).ok) {
          return invariant('The MCP registration must not hold a credential value', {
            path: entry.file.path,
          });
        }
        result.push(entry);
      }
    }
    return ok(result);
  }

  /**
   * Compares what already sits in a step directory with the bundle. Returns the entries that
   * still need writing; identical files are left alone and any other content is refused.
   */
  private async checkExisting(
    runDir: string,
    mapped: readonly MappedFile[],
  ): Promise<Result<readonly MappedFile[]>> {
    const byRelative = new Map(mapped.map((entry) => [entry.relative, entry]));
    const stepDirectories = new Set<string>();
    for (const entry of mapped) {
      const [top, step] = entry.relative.split('/');
      if ((top === 'context' || top === 'steps') && step !== undefined) {
        stepDirectories.add(`${top}/${step}`);
      }
    }
    for (const directory of stepDirectories) {
      const target = path.join(runDir, directory);
      const stat = await lstatOrNull(target);
      if (stat === null) {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return invariant('A step directory is not a real directory', { path: directory });
      }
      let existing: readonly string[];
      try {
        existing = await listFiles(target);
      } catch {
        return invariant('A step directory holds a symbolic link', { path: directory });
      }
      for (const name of existing) {
        const relative = `${directory}/${name}`;
        const planned = byRelative.get(relative);
        if (planned === undefined) {
          return invariant('A step directory holds a file the bundle does not list', {
            path: relative,
          });
        }
      }
    }
    const toWrite: MappedFile[] = [];
    for (const entry of mapped) {
      const target = path.join(runDir, entry.relative);
      const stat = await lstatOrNull(target);
      if (stat === null) {
        toWrite.push(entry);
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return invariant('A bundle path is not a regular file', { path: entry.relative });
      }
      const current = await readFile(target, 'utf8');
      if (current !== entry.content) {
        return invariant('A file already exists with different content', { path: entry.relative });
      }
    }
    return ok(toWrite);
  }

  private async writeFiles(runDir: string, toWrite: readonly MappedFile[]): Promise<Result<void>> {
    await mkdir(runDir, { recursive: true, mode: DIR_WRITE_MODE });
    await chmod(runDir, DIR_WRITE_MODE);
    for (const entry of toWrite) {
      const target = path.join(runDir, entry.relative);
      const directory = path.dirname(target);
      const segments = path
        .relative(runDir, directory)
        .split(path.sep)
        .filter((s) => s.length > 0);
      let current = runDir;
      for (const segment of segments) {
        current = path.join(current, segment);
        if ((await lstatOrNull(current)) === null) {
          await mkdir(current, { mode: DIR_WRITE_MODE });
        }
        await chmod(current, DIR_WRITE_MODE);
      }
      const written = await writeFileAtomic(target, entry.content, { mode: FILE_WRITE_MODE });
      if (!written.ok) {
        return written;
      }
      const readBack = await readFile(target, 'utf8');
      if (fileHash(readBack) !== fileHash(entry.content)) {
        return invariant('A written file does not read back as written', { path: entry.relative });
      }
    }
    return ok(undefined);
  }

  private async createWorkDirs(runDir: string): Promise<void> {
    for (const name of [...RUN_WORK_DIRS, 'context', 'steps']) {
      const target = path.join(runDir, name);
      const existing = await lstatOrNull(target);
      if (existing === null) {
        await mkdir(target, { mode: DIR_WRITE_MODE });
        continue;
      }
      // `prepare` seals `shims/` (and later `hooks/`); a later step's write must not reopen them.
      if (name === 'shims' || name === 'hooks') {
        continue;
      }
      await chmod(target, DIR_WRITE_MODE);
    }
  }
}

async function directoryBytes(target: string): Promise<number> {
  const stat = await lstatOrNull(target);
  if (stat === null) {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.size;
  }
  let total = 0;
  for (const entry of await readdir(target)) {
    total += await directoryBytes(path.join(target, entry));
  }
  return total;
}

async function makeTreeWritable(target: string): Promise<void> {
  const stat = await lstatOrNull(target);
  if (stat === null || stat.isSymbolicLink()) {
    return;
  }
  if (stat.isDirectory()) {
    await chmodQuiet(target, DIR_WRITE_MODE);
    for (const entry of await readdir(target)) {
      await makeTreeWritable(path.join(target, entry));
    }
  } else {
    await chmodQuiet(target, FILE_WRITE_MODE);
  }
}

export type PruneRunDirectoriesInput = {
  readonly runsRoot: string;
  readonly endedRuns: readonly { readonly runDir: string; readonly endedAt: Iso8601 }[];
  readonly activeRunDirs: ReadonlySet<string>;
  readonly now: Iso8601;
};

export type PruneRunDirectoriesResult = {
  readonly removed: number;
  readonly bytesFreed: number;
  readonly totalBytes: number;
};

/**
 * Removes every ended run directory older than {@link RUN_DIR_RETENTION_DAYS} that no cage holds
 * and reports how many bytes remain under the runs root. A path outside the runs root refuses
 * the whole call before anything is removed.
 */
export async function pruneRunDirectories(
  input: PruneRunDirectoriesInput,
): Promise<Result<PruneRunDirectoriesResult>> {
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) {
    return err(appError('validation_failed', 'The current time is not a valid timestamp'));
  }
  const rootExists = await lstatOrNull(input.runsRoot);
  if (rootExists === null) {
    return ok({ removed: 0, bytesFreed: 0, totalBytes: 0 });
  }
  const targets: string[] = [];
  try {
    for (const run of input.endedRuns) {
      const relative = path.relative(input.runsRoot, run.runDir);
      const inside = await resolveInside(input.runsRoot, relative);
      if (relative === '' || !inside.ok) {
        return err(appError('forbidden', 'A run directory lies outside the runs root'));
      }
      const endedAt = Date.parse(run.endedAt);
      if (Number.isNaN(endedAt)) {
        return err(appError('validation_failed', 'A run end time is not a valid timestamp'));
      }
      const old = now - endedAt > RUN_DIR_RETENTION_DAYS * MILLIS_PER_DAY;
      if (old && !input.activeRunDirs.has(run.runDir)) {
        targets.push(path.join(input.runsRoot, relative));
      }
    }
    let removed = 0;
    let bytesFreed = 0;
    for (const target of targets) {
      if ((await lstatOrNull(target)) === null) {
        continue;
      }
      bytesFreed += await directoryBytes(target);
      await makeTreeWritable(target);
      await rm(target, { recursive: true, force: true });
      removed += 1;
    }
    return ok({ removed, bytesFreed, totalBytes: await directoryBytes(input.runsRoot) });
  } catch (cause) {
    return err(appError('unavailable', 'Could not prune run directories', undefined, cause));
  }
}
