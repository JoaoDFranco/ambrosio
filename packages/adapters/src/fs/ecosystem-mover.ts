// SPDX-License-Identifier: Apache-2.0
// Reversible archive moves for agent configuration files and the encrypted backup of a scan. The
// mover has no delete operation: a file leaves its place only by moving into the dated archive.

import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { EcosystemBackup, EcosystemMover, EcosystemMoveResult } from '@ambrosio/app-platform';
import type { EcosystemScanItem } from '@ambrosio/domain-platform';
import { validateWorkspaceSlug, workspaceRootPath } from '@ambrosio/domain-platform';
import { appError, err, ok, sha256Hex, type Clock, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, type WorkspaceSlug } from '@ambrosio/schemas';

import { runProcess as defaultRunProcess } from '../system/process.js';
import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { createArchive, timestampedArchiveName } from './archive.js';
import { writeJsonAtomic } from './atomic.js';
import { assertInsideWorkspace } from './workspace-roots.js';

const AGENT_HOME_DIRECTORIES = ['.cursor', '.claude', '.codex', '.gemini'] as const;
const ARCHIVE_DIRNAME = 'archive';
const BACKUPS_DIRNAME = 'backups';
const MANIFEST_FILENAME = 'manifest.json';
const DATE_DIRECTORY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const GIT_PROBE_TIMEOUT_MS = 15_000;

export type ArchiveManifestRecord = {
  readonly originalPath: string;
  readonly archivedPath: string;
  readonly sha256: string;
  readonly mode: number;
};

export type FsEcosystemMoverDeps = {
  /** The user's home directory; `~` in paths resolves against it. */
  readonly homeDir: string;
  /** The Ambrosio home, normally `<homeDir>/.ambrosio`. */
  readonly ambrosioHome: string;
  readonly workspaceSlug: string;
  readonly codeRoots: readonly string[];
  readonly runProcess?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

function fail(message: string): EcosystemMoveResult {
  return { ok: false, errorMessage: message };
}

function errnoCode(cause: unknown): string | undefined {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function digestOf(file: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}

function expandHome(homeDir: string, candidate: string): string {
  if (candidate === '~') {
    return homeDir;
  }
  if (candidate.startsWith('~/')) {
    return path.join(homeDir, candidate.slice(2));
  }
  return candidate;
}

async function existingRealpath(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

class WorkspaceArchive {
  readonly root: string;

  constructor(ambrosioHome: string, slug: WorkspaceSlug) {
    this.root = path.join(workspaceRootPath(ambrosioHome, slug), ARCHIVE_DIRNAME);
  }

  manifestPath(dateDir: string): string {
    return path.join(dateDir, MANIFEST_FILENAME);
  }

  /** The dated directory that holds a path inside the archive, or null when it is outside. */
  dateDirectoryOf(candidate: string): string | null {
    const relative = path.relative(this.root, path.resolve(candidate));
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      return null;
    }
    const [date, ...rest] = relative.split(path.sep);
    if (date === undefined || rest.length === 0 || !DATE_DIRECTORY_PATTERN.test(date)) {
      return null;
    }
    return path.join(this.root, date);
  }
}

async function readManifest(file: string): Promise<readonly ArchiveManifestRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const records: ArchiveManifestRecord[] = [];
    for (const row of parsed as unknown[]) {
      if (
        typeof row === 'object' &&
        row !== null &&
        typeof (row as ArchiveManifestRecord).originalPath === 'string' &&
        typeof (row as ArchiveManifestRecord).archivedPath === 'string' &&
        typeof (row as ArchiveManifestRecord).sha256 === 'string' &&
        typeof (row as ArchiveManifestRecord).mode === 'number'
      ) {
        records.push(row as ArchiveManifestRecord);
      }
    }
    return records;
  } catch {
    return [];
  }
}

/** Moves agent configuration files into the workspace archive and restores them byte for byte. */
export class FsEcosystemMover implements EcosystemMover {
  readonly #deps: FsEcosystemMoverDeps;
  readonly #archive: WorkspaceArchive;

  constructor(deps: FsEcosystemMoverDeps) {
    const slug = validateWorkspaceSlug(deps.workspaceSlug);
    if (!slug.ok) {
      throw new Error('workspace slug is invalid');
    }
    this.#deps = deps;
    this.#archive = new WorkspaceArchive(deps.ambrosioHome, slug.value);
  }

  async move(from: string, to: string): Promise<EcosystemMoveResult> {
    const source = expandHome(this.#deps.homeDir, from);
    const target = expandHome(this.#deps.homeDir, to);
    const dateDir = this.#archive.dateDirectoryOf(target);
    if (dateDir === null) {
      return fail('forbidden');
    }
    if (!(await this.#insideAllowedRoots(source))) {
      return fail('forbidden');
    }
    let info;
    try {
      info = await lstat(source);
    } catch {
      return fail('not_found');
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      return fail('forbidden');
    }
    const tracked = await this.#trackedInGit(source);
    if (!tracked.ok) {
      return fail(tracked.error.code === 'forbidden' ? 'forbidden' : 'unavailable');
    }
    if (tracked.value) {
      return fail('forbidden');
    }
    try {
      await mkdir(dateDir, { recursive: true, mode: HOME_DIR_MODE });
      const archiveReal = await existingRealpath(this.#archive.root);
      const placed = await assertInsideWorkspace({
        rootRealpath: archiveReal ?? this.#archive.root,
        repoRealpaths: [],
        candidate: target,
      });
      if (!placed.ok) {
        return fail('forbidden');
      }
      if (await pathExists(placed.value)) {
        return fail('conflict');
      }
      await mkdir(path.dirname(placed.value), { recursive: true, mode: HOME_DIR_MODE });
      const digest = await digestOf(source);
      const mode = info.mode & 0o777;
      const moved = await relocate(source, placed.value, digest);
      if (!moved.ok) {
        return fail(moved.error.message);
      }
      const manifestFile = this.#archive.manifestPath(dateDir);
      const records = await readManifest(manifestFile);
      const written = await writeJsonAtomic(manifestFile, [
        ...records,
        { originalPath: source, archivedPath: placed.value, sha256: digest, mode },
      ]);
      if (!written.ok) {
        return fail('io_error');
      }
      return { ok: true };
    } catch {
      return fail('io_error');
    }
  }

  async restore(fromArchivePath: string, toOriginalPath: string): Promise<EcosystemMoveResult> {
    const archived = expandHome(this.#deps.homeDir, fromArchivePath);
    const original = expandHome(this.#deps.homeDir, toOriginalPath);
    const dateDir = this.#archive.dateDirectoryOf(archived);
    if (dateDir === null) {
      return fail('forbidden');
    }
    if (!(await this.#insideAllowedRoots(original))) {
      return fail('forbidden');
    }
    const record = (await readManifest(this.#archive.manifestPath(dateDir))).find(
      (row) => row.archivedPath === archived && row.originalPath === original,
    );
    if (record === undefined) {
      return fail('not_found');
    }
    try {
      const archivedInfo = await lstat(archived);
      if (archivedInfo.isSymbolicLink() || !archivedInfo.isFile()) {
        return fail('forbidden');
      }
      if ((await digestOf(archived)) !== record.sha256) {
        return fail('checksum_mismatch');
      }
      if (await pathExists(original)) {
        const sameBytes = (await digestOf(original)) === record.sha256;
        return sameBytes ? { ok: true } : fail('conflict');
      }
      await mkdir(path.dirname(original), { recursive: true });
      const moved = await relocate(archived, original, record.sha256);
      if (!moved.ok) {
        return fail(moved.error.message);
      }
      await chmod(original, record.mode);
      if ((await digestOf(original)) !== record.sha256) {
        return fail('checksum_mismatch');
      }
      return { ok: true };
    } catch {
      return fail('io_error');
    }
  }

  async #insideAllowedRoots(candidate: string): Promise<boolean> {
    if (!path.isAbsolute(candidate)) {
      return false;
    }
    const roots: string[] = [];
    for (const dir of AGENT_HOME_DIRECTORIES) {
      const real = await existingRealpath(path.join(this.#deps.homeDir, dir));
      if (real !== null) {
        roots.push(real);
      }
    }
    for (const codeRoot of this.#deps.codeRoots) {
      const real = await existingRealpath(codeRoot);
      if (real !== null) {
        roots.push(real);
      }
    }
    const [first, ...rest] = roots;
    if (first === undefined) {
      return false;
    }
    const checked = await assertInsideWorkspace({
      rootRealpath: first,
      repoRealpaths: rest,
      candidate,
    });
    return checked.ok;
  }

  async #trackedInGit(file: string): Promise<Result<boolean>> {
    const runner = this.#deps.runProcess ?? defaultRunProcess;
    const dir = path.dirname(file);
    const inCodeRoot = this.#deps.codeRoots.some((root) => {
      const resolved = path.resolve(root);
      return file === resolved || file.startsWith(`${resolved}${path.sep}`);
    });
    const result = await runner({
      command: 'git',
      args: ['-C', dir, 'ls-files', '--error-unmatch', '--', path.basename(file)],
      cwd: dir,
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
    });
    if (!result.ok) {
      return inCodeRoot
        ? err(appError('forbidden', 'Could not verify whether the path is tracked by git'))
        : ok(false);
    }
    if (result.value.exitCode === 0) {
      return ok(true);
    }
    if (result.value.exitCode === 1) {
      return ok(false);
    }
    return inCodeRoot
      ? err(appError('forbidden', 'Could not verify whether the path is tracked by git'))
      : ok(false);
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function relocate(from: string, to: string, expectedSha256: string): Promise<Result<void>> {
  try {
    await rename(from, to);
    return ok(undefined);
  } catch (cause) {
    if (errnoCode(cause) !== 'EXDEV') {
      return err(appError('unavailable', 'io_error'));
    }
  }
  try {
    await copyFile(from, to, fsConstants.COPYFILE_EXCL);
    if ((await digestOf(to)) !== expectedSha256) {
      await unlink(to);
      return err(appError('external_failed', 'checksum_mismatch'));
    }
    await unlink(from);
    return ok(undefined);
  } catch {
    return err(appError('unavailable', 'io_error'));
  }
}

export type FsEcosystemBackupDeps = {
  readonly homeDir: string;
  readonly ambrosioHome: string;
  readonly workspaceSlug: string;
  /** 32-byte key read from the keychain by the caller. */
  readonly key: Uint8Array;
  readonly clock: Clock;
};

/** Writes the encrypted backup of a scan's files; restore plans come from the database, not here. */
export class FsEcosystemBackup implements EcosystemBackup {
  readonly #deps: FsEcosystemBackupDeps;

  constructor(deps: FsEcosystemBackupDeps) {
    this.#deps = deps;
  }

  async create(
    _ctx: UseCaseContext,
    scanId: string,
    items: readonly EcosystemScanItem[],
  ): Promise<Result<{ readonly archiveId: string; readonly manifestSha256: string }>> {
    const slug = validateWorkspaceSlug(this.#deps.workspaceSlug);
    if (!slug.ok) {
      return slug;
    }
    const filesystemRoot = path.parse(this.#deps.homeDir).root;
    const entries = new Set<string>();
    for (const item of items) {
      const [rawPath] = item.entry.path.split('#');
      if (rawPath === undefined || item.entry.kind === 'mcp-server') {
        continue;
      }
      const absolute = expandHome(this.#deps.homeDir, rawPath);
      entries.add(path.relative(filesystemRoot, absolute));
    }
    const backupsDir = path.join(
      workspaceRootPath(this.#deps.ambrosioHome, slug.value),
      BACKUPS_DIRNAME,
    );
    try {
      await mkdir(backupsDir, { recursive: true, mode: HOME_DIR_MODE });
    } catch (cause) {
      return err(
        appError('unavailable', 'Could not create the backups directory', undefined, cause),
      );
    }
    const name = timestampedArchiveName(`ecosystem-${scanId}`, this.#deps.clock.now());
    if (!name.ok) {
      return name;
    }
    const archiveId = `${name.value}.tar.enc`;
    const manifest = await createArchive({
      sourceRoot: filesystemRoot,
      entries: [...entries],
      outFile: path.join(backupsDir, archiveId),
      key: this.#deps.key,
      clock: this.#deps.clock,
    });
    if (!manifest.ok) {
      return manifest;
    }
    return ok({ archiveId, manifestSha256: sha256Hex(JSON.stringify(manifest.value)) });
  }

  async verifyRestoredDigest(file: string, expectedSha256: string): Promise<Result<void>> {
    const expected = expectedSha256.startsWith('sha256:')
      ? expectedSha256.slice('sha256:'.length)
      : expectedSha256;
    let bytes: Buffer;
    try {
      bytes = await readFile(expandHome(this.#deps.homeDir, file));
    } catch (cause) {
      return err(appError('unavailable', 'Could not read the file to verify', undefined, cause));
    }
    if (sha256Hex(bytes) !== expected) {
      return err(appError('validation_failed', 'File digest does not match the archive manifest'));
    }
    return ok(undefined);
  }
}
