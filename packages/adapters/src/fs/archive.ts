// SPDX-License-Identifier: Apache-2.0
// Tar archives with sha256 manifests and optional AES-256-GCM encryption for Ambrosio backups.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Clock } from '@ambrosio/kernel';
import { appError, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, HOME_FILE_MODE } from '@ambrosio/schemas';
import * as tar from 'tar';

import { writeFileAtomic } from './atomic.js';
import { resolveInside, safeSegment } from './safe-path.js';

/** Default chosen: fixed manifest filename inside every Ambrosio tar archive. */
export const ARCHIVE_MANIFEST_NAME = 'manifest.json';

/** Default chosen: magic bytes identifying AES-256-GCM encrypted Ambrosio archives. */
export const ENCRYPTED_ARCHIVE_MAGIC = Buffer.from('AMBROSIOENC1', 'ascii');

const ARCHIVE_FORMAT_VERSION = 1;
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const AES_KEY_LENGTH = 32;

export type ArchiveEntry = {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
  readonly contentHash: string;
};

export type ArchiveManifest = {
  readonly formatVersion: number;
  readonly createdAt: string;
  readonly entries: readonly ArchiveEntry[];
};

export type CreateArchiveInput = {
  readonly sourceRoot: string;
  readonly entries: readonly string[];
  readonly outFile: string;
  readonly key?: Uint8Array | undefined;
  readonly clock: Clock;
};

export type ExtractArchiveInput = {
  readonly archiveFile: string;
  readonly targetRoot: string;
  readonly key?: Uint8Array | undefined;
};

function validateKey(key: Uint8Array | undefined): Result<Uint8Array | undefined> {
  if (key === undefined) {
    return ok(undefined);
  }
  if (key.length !== AES_KEY_LENGTH) {
    return err(appError('validation_failed', 'Archive encryption key must be 32 bytes'));
  }
  return ok(key);
}

function comparePaths(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function normaliseTarPath(entryPath: string): Result<string> {
  if (path.isAbsolute(entryPath)) {
    return err(appError('forbidden', 'Archive entry path must be relative'));
  }
  const normalised = path.posix.normalize(entryPath.replace(/\\/g, '/'));
  if (normalised === '..' || normalised.startsWith('../') || normalised.includes('/../')) {
    return err(appError('forbidden', 'Archive entry path must not traverse upward'));
  }
  if (normalised.includes('\0')) {
    return err(appError('validation_failed', 'Archive entry path must not contain NUL bytes'));
  }
  return ok(normalised === '.' ? '' : normalised);
}

async function collectManifestEntries(
  sourceRoot: string,
  entries: readonly string[],
): Promise<Result<ArchiveEntry[]>> {
  const fs = await import('node:fs/promises');
  const sorted = [...entries].sort(comparePaths);
  const manifestEntries: ArchiveEntry[] = [];
  const seenPaths = new Set<string>();
  for (const relative of sorted) {
    const normalised = normaliseTarPath(relative);
    if (!normalised.ok) {
      return normalised;
    }
    if (normalised.value.length === 0) {
      return err(appError('validation_failed', 'Archive entry path must not be empty'));
    }
    if (seenPaths.has(normalised.value)) {
      return err(appError('validation_failed', 'Duplicate archive entry path'));
    }
    seenPaths.add(normalised.value);
    if (normalised.value === ARCHIVE_MANIFEST_NAME) {
      return err(appError('validation_failed', 'Archive entry path is reserved'));
    }
    const inside = await resolveInside(sourceRoot, normalised.value);
    if (!inside.ok) {
      return inside;
    }
    const lexicalPath = path.join(sourceRoot, normalised.value);
    let stat;
    try {
      stat = await fs.lstat(lexicalPath);
    } catch (cause) {
      return err(appError('unavailable', 'Could not read archive source file', undefined, cause));
    }
    if (stat.isSymbolicLink()) {
      return err(appError('forbidden', 'Archive source must not be a symbolic link'));
    }
    if (!stat.isFile()) {
      return err(appError('forbidden', 'Archive source must be a regular file'));
    }
    let data: Buffer;
    try {
      data = await fs.readFile(lexicalPath);
    } catch (cause) {
      return err(appError('unavailable', 'Could not read archive source file', undefined, cause));
    }
    manifestEntries.push({
      path: normalised.value,
      size: data.length,
      mode: stat.mode & 0o777,
      contentHash: `sha256:${sha256Hex(data)}`,
    });
  }
  return ok(manifestEntries);
}

async function buildTarBytes(
  sourceRoot: string,
  manifest: ArchiveManifest,
): Promise<Result<Buffer>> {
  const fs = await import('node:fs/promises');
  const staging = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-archive-'));
  try {
    for (const entry of manifest.entries) {
      const resolved = await resolveInside(sourceRoot, entry.path);
      if (!resolved.ok) {
        return resolved;
      }
      const dest = path.join(staging, entry.path);
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: HOME_DIR_MODE });
      await fs.copyFile(resolved.value, dest);
      await fs.chmod(dest, HOME_FILE_MODE);
    }
    const manifestPath = path.join(staging, ARCHIVE_MANIFEST_NAME);
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, { mode: HOME_FILE_MODE });
    const tarPath = path.join(staging, 'bundle.tar');
    const paths = [...manifest.entries.map((entry) => entry.path), ARCHIVE_MANIFEST_NAME];
    await tar.c({ file: tarPath, cwd: staging, portable: true, mode: HOME_FILE_MODE }, paths);
    return ok(await readFile(tarPath));
  } catch (cause) {
    return err(appError('unavailable', 'Could not build tar archive', undefined, cause));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function encryptTar(tarBytes: Buffer, key: Uint8Array): Buffer {
  const iv = randomBytes(GCM_IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(tarBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENCRYPTED_ARCHIVE_MAGIC, iv, ciphertext, tag]);
}

function isEncryptedArchive(data: Buffer): boolean {
  return (
    data.length >= ENCRYPTED_ARCHIVE_MAGIC.length &&
    data.subarray(0, ENCRYPTED_ARCHIVE_MAGIC.length).equals(ENCRYPTED_ARCHIVE_MAGIC)
  );
}

function decryptTar(data: Buffer, key: Uint8Array | undefined): Result<Buffer> {
  if (!isEncryptedArchive(data)) {
    return ok(data);
  }
  if (key === undefined) {
    return err(appError('validation_failed', 'Archive is encrypted but no key was provided'));
  }
  if (key.length !== AES_KEY_LENGTH) {
    return err(appError('validation_failed', 'Archive encryption key must be 32 bytes'));
  }
  if (data.length < ENCRYPTED_ARCHIVE_MAGIC.length + GCM_IV_LENGTH + GCM_TAG_LENGTH) {
    return err(appError('validation_failed', 'Encrypted archive is truncated'));
  }
  const iv = data.subarray(
    ENCRYPTED_ARCHIVE_MAGIC.length,
    ENCRYPTED_ARCHIVE_MAGIC.length + GCM_IV_LENGTH,
  );
  const tag = data.subarray(data.length - GCM_TAG_LENGTH);
  const ciphertext = data.subarray(
    ENCRYPTED_ARCHIVE_MAGIC.length + GCM_IV_LENGTH,
    data.length - GCM_TAG_LENGTH,
  );
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return ok(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  } catch {
    return err(appError('validation_failed', 'Archive decryption or authentication failed'));
  }
}

async function readArchiveBytes(archiveFile: string): Promise<Result<Buffer>> {
  try {
    return ok(await readFile(archiveFile));
  } catch (cause) {
    return err(appError('unavailable', 'Could not read archive file', undefined, cause));
  }
}

async function withTarFile<T>(tarBytes: Buffer, run: (tarPath: string) => Promise<T>): Promise<T> {
  const staging = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-tar-'));
  const tarPath = path.join(staging, 'bundle.tar');
  try {
    await writeFile(tarPath, tarBytes);
    return await run(tarPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

type TarEntryKind = 'file' | 'directory' | 'link' | 'symlink' | 'other';

async function listTarEntries(tarBytes: Buffer): Promise<Result<Map<string, TarEntryKind>>> {
  const entries = new Map<string, TarEntryKind>();
  let failure: ReturnType<typeof appError> | undefined;
  try {
    await withTarFile(tarBytes, async (tarPath) => {
      await tar.t({
        file: tarPath,
        onReadEntry(entry) {
          if (failure !== undefined) {
            return;
          }
          const rawPath = entry.path.replace(/\\/g, '/');
          const normalised = normaliseTarPath(rawPath);
          if (!normalised.ok) {
            failure = normalised.error;
            return;
          }
          const entryPath = normalised.value;
          if (rawPath !== entryPath) {
            failure = appError('forbidden', 'Archive entry path must be canonical');
            return;
          }
          if (entryPath.length === 0) {
            failure = appError('forbidden', 'Archive entry path must not be empty');
            return;
          }
          if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
            failure = appError('forbidden', 'Archive must not contain links');
            return;
          }
          if (entries.has(entryPath)) {
            failure = appError('validation_failed', 'Archive contains duplicate entry paths');
            return;
          }
          if (entry.type === 'Directory') {
            entries.set(entryPath, 'directory');
            return;
          }
          if (entry.type === 'File' || entry.type === 'OldFile') {
            entries.set(entryPath, 'file');
            return;
          }
          entries.set(entryPath, 'other');
        },
      });
    });
    if (failure !== undefined) {
      return err(failure);
    }
    return ok(entries);
  } catch (cause) {
    return err(appError('unavailable', 'Could not list tar archive', undefined, cause));
  }
}

async function readManifestFromTar(tarBytes: Buffer): Promise<Result<ArchiveManifest>> {
  const chunks: Buffer[] = [];
  let failure: ReturnType<typeof appError> | undefined;
  let foundManifest = false;
  try {
    await withTarFile(tarBytes, async (tarPath) => {
      await tar.t({
        file: tarPath,
        onReadEntry(entry) {
          if (failure !== undefined) {
            return;
          }
          const rawPath = entry.path.replace(/\\/g, '/');
          const normalised = normaliseTarPath(rawPath);
          if (!normalised.ok) {
            failure = normalised.error;
            return;
          }
          const entryPath = normalised.value;
          if (rawPath !== entryPath) {
            failure = appError('forbidden', 'Archive entry path must be canonical');
            return;
          }
          if (entryPath !== ARCHIVE_MANIFEST_NAME) {
            return;
          }
          if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
            failure = appError('forbidden', 'Archive must not contain links');
            return;
          }
          foundManifest = true;
          entry.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });
        },
      });
    });
  } catch (cause) {
    return err(appError('unavailable', 'Could not read archive manifest', undefined, cause));
  }
  if (failure !== undefined) {
    return err(failure);
  }
  const manifestText = Buffer.concat(chunks).toString('utf8');
  if (!foundManifest || manifestText.trim().length === 0) {
    return err(appError('validation_failed', 'Archive manifest is missing'));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText) as unknown;
  } catch {
    return err(appError('validation_failed', 'Archive manifest is not valid JSON'));
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return err(appError('validation_failed', 'Archive manifest has invalid shape'));
  }
  const record = parsed as Record<string, unknown>;
  const formatVersion = record['formatVersion'];
  const createdAt = record['createdAt'];
  const rawEntries = record['entries'];
  if (
    typeof formatVersion !== 'number' ||
    typeof createdAt !== 'string' ||
    !Array.isArray(rawEntries)
  ) {
    return err(appError('validation_failed', 'Archive manifest has invalid shape'));
  }
  const manifestEntries: ArchiveEntry[] = [];
  for (const item of rawEntries) {
    if (typeof item !== 'object' || item === null) {
      return err(appError('validation_failed', 'Archive manifest entry is invalid'));
    }
    const entryRecord = item as Record<string, unknown>;
    const entryPath = entryRecord['path'];
    const size = entryRecord['size'];
    const mode = entryRecord['mode'];
    const contentHash = entryRecord['contentHash'];
    if (
      typeof entryPath !== 'string' ||
      typeof size !== 'number' ||
      typeof mode !== 'number' ||
      typeof contentHash !== 'string'
    ) {
      return err(appError('validation_failed', 'Archive manifest entry is invalid'));
    }
    manifestEntries.push({ path: entryPath, size, mode, contentHash });
  }
  manifestEntries.sort((a, b) => comparePaths(a.path, b.path));
  return ok({ formatVersion, createdAt, entries: manifestEntries });
}

function expectedTarPaths(manifest: ArchiveManifest): string[] {
  return [...manifest.entries.map((entry) => entry.path), ARCHIVE_MANIFEST_NAME].sort(comparePaths);
}

async function verifyManifestAgainstTar(
  tarBytes: Buffer,
  manifest: ArchiveManifest,
): Promise<Result<void>> {
  const listed = await listTarEntries(tarBytes);
  if (!listed.ok) {
    return listed;
  }
  const expected = expectedTarPaths(manifest);
  const actual = [...listed.value.keys()].sort(comparePaths);
  if (actual.length !== expected.length) {
    return err(appError('validation_failed', 'Archive contents do not match the manifest'));
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (expected[index] !== actual[index]) {
      return err(appError('validation_failed', 'Archive contents do not match the manifest'));
    }
  }
  for (const entryPath of manifest.entries.map((entry) => entry.path)) {
    if (listed.value.get(entryPath) !== 'file') {
      return err(appError('validation_failed', 'Archive entry must be a regular file'));
    }
  }
  if (listed.value.get(ARCHIVE_MANIFEST_NAME) !== 'file') {
    return err(appError('validation_failed', 'Archive manifest must be a regular file'));
  }
  return ok(undefined);
}

async function hashTarEntry(tarBytes: Buffer, entryPath: string): Promise<Result<string>> {
  return withTarFile(tarBytes, (tarPath) => {
    return new Promise((resolve) => {
      let settled = false;
      const chunks: Buffer[] = [];
      const finish = (result: Result<string>): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };
      void tar
        .t({
          file: tarPath,
          filter: (pathInTar) => {
            const rawPath = pathInTar.replace(/\\/g, '/');
            const normalised = normaliseTarPath(rawPath);
            return normalised.ok && rawPath === normalised.value && normalised.value === entryPath;
          },
          onReadEntry(entry) {
            entry.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
            });
            entry.on('end', () => {
              finish(ok(`sha256:${sha256Hex(Buffer.concat(chunks))}`));
            });
            entry.on('error', (cause) => {
              finish(err(appError('unavailable', 'Could not read tar entry', undefined, cause)));
            });
          },
        })
        .then(() => {
          finish(err(appError('validation_failed', 'Archive entry is missing from tar')));
        })
        .catch((cause) => {
          finish(err(appError('unavailable', 'Could not read tar entry', undefined, cause)));
        });
    });
  });
}

async function verifyManifestHashes(
  tarBytes: Buffer,
  manifest: ArchiveManifest,
): Promise<Result<void>> {
  for (const entry of manifest.entries) {
    const hashResult = await hashTarEntry(tarBytes, entry.path);
    if (!hashResult.ok) {
      return hashResult;
    }
    if (hashResult.value !== entry.contentHash) {
      return err(appError('validation_failed', 'Archive entry hash does not match the manifest'));
    }
  }
  return ok(undefined);
}

/** Builds a tar archive with manifest and optional AES-256-GCM encryption. */
export async function createArchive(input: CreateArchiveInput): Promise<Result<ArchiveManifest>> {
  const keyResult = validateKey(input.key);
  if (!keyResult.ok) {
    return keyResult;
  }
  const entriesResult = await collectManifestEntries(input.sourceRoot, input.entries);
  if (!entriesResult.ok) {
    return entriesResult;
  }
  const manifest: ArchiveManifest = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    createdAt: input.clock.now().toISOString(),
    entries: entriesResult.value,
  };
  const tarBytesResult = await buildTarBytes(input.sourceRoot, manifest);
  if (!tarBytesResult.ok) {
    return tarBytesResult;
  }
  let output = tarBytesResult.value;
  if (keyResult.value !== undefined) {
    output = encryptTar(output, keyResult.value);
  }
  const written = await writeFileAtomic(input.outFile, output, { mode: HOME_FILE_MODE });
  if (!written.ok) {
    return written;
  }
  return ok(manifest);
}

async function materialiseTar(
  archiveFile: string,
  key: Uint8Array | undefined,
): Promise<Result<Buffer>> {
  const raw = await readArchiveBytes(archiveFile);
  if (!raw.ok) {
    return raw;
  }
  if (isEncryptedArchive(raw.value)) {
    return decryptTar(raw.value, key);
  }
  if (key !== undefined) {
    return err(appError('validation_failed', 'Archive is not encrypted but a key was provided'));
  }
  return ok(raw.value);
}

/** Verifies archive authentication, manifest integrity and entry hashes without extracting. */
export async function verifyArchive(
  archiveFile: string,
  key?: Uint8Array,
): Promise<Result<ArchiveManifest>> {
  const keyResult = validateKey(key);
  if (!keyResult.ok) {
    return keyResult;
  }
  const tarBytes = await materialiseTar(archiveFile, keyResult.value);
  if (!tarBytes.ok) {
    return tarBytes;
  }
  const manifest = await readManifestFromTar(tarBytes.value);
  if (!manifest.ok) {
    return manifest;
  }
  const shape = await verifyManifestAgainstTar(tarBytes.value, manifest.value);
  if (!shape.ok) {
    return shape;
  }
  const hashes = await verifyManifestHashes(tarBytes.value, manifest.value);
  if (!hashes.ok) {
    return hashes;
  }
  return manifest;
}

/** Extracts a verified archive under targetRoot with fixed file and directory modes. */
export async function extractArchive(input: ExtractArchiveInput): Promise<Result<ArchiveManifest>> {
  const keyResult = validateKey(input.key);
  if (!keyResult.ok) {
    return keyResult;
  }
  const tarBytes = await materialiseTar(input.archiveFile, keyResult.value);
  if (!tarBytes.ok) {
    return tarBytes;
  }
  const manifest = await readManifestFromTar(tarBytes.value);
  if (!manifest.ok) {
    return manifest;
  }
  const shape = await verifyManifestAgainstTar(tarBytes.value, manifest.value);
  if (!shape.ok) {
    return shape;
  }
  const hashes = await verifyManifestHashes(tarBytes.value, manifest.value);
  if (!hashes.ok) {
    return hashes;
  }

  const fs = await import('node:fs/promises');
  const staging = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-extract-'));
  const tarPath = path.join(staging, 'bundle.tar');
  try {
    await writeFile(tarPath, tarBytes.value);
    await tar.x({
      file: tarPath,
      cwd: staging,
      filter: (entryPath) => entryPath !== ARCHIVE_MANIFEST_NAME,
    });

    for (const entry of manifest.value.entries) {
      const extracted = path.join(staging, entry.path);
      const targetResult = await resolveInside(input.targetRoot, entry.path);
      if (!targetResult.ok) {
        return targetResult;
      }
      await fs.mkdir(path.dirname(targetResult.value), { recursive: true, mode: HOME_DIR_MODE });
      await fs.copyFile(extracted, targetResult.value);
      await fs.chmod(targetResult.value, HOME_FILE_MODE);
      const written = await fs.readFile(targetResult.value);
      const hash = `sha256:${sha256Hex(written)}`;
      if (hash !== entry.contentHash) {
        return err(
          appError('validation_failed', 'Extracted file hash does not match the manifest'),
        );
      }
    }
    return ok(manifest.value);
  } catch (cause) {
    return err(appError('unavailable', 'Could not extract archive', undefined, cause));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Returns a single safe archive filename segment with an injected timestamp. */
export function timestampedArchiveName(prefix: string, now: Date): Result<string> {
  const prefixSegment = safeSegment(prefix);
  if (!prefixSegment.ok) {
    return prefixSegment;
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const name = `${prefixSegment.value}-${stamp}`;
  return safeSegment(name);
}
