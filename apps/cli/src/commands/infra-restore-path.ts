// SPDX-License-Identifier: Apache-2.0
/**
 * Restore dump path resolution and stability checks before pg_restore.
 */

import { constants as fsConstants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

function relativeEscapesRoot(resolved: string, root: string): boolean {
  const relative = path.relative(root, resolved);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

export type RestoreDumpIdentity = {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
};

/** Resolves a backup dump to an absolute path and records dev/ino for swap-race checks. */
export async function resolveRestorePath(
  fileArg: string,
  cwd: string = process.cwd(),
): Promise<Result<RestoreDumpIdentity, AppError>> {
  const candidate = path.isAbsolute(fileArg) ? fileArg : path.resolve(cwd, fileArg);
  if (!path.isAbsolute(fileArg) && relativeEscapesRoot(candidate, path.resolve(cwd))) {
    return err(appError('validation_failed', 'Backup path is not safe'));
  }
  let entryStat;
  try {
    entryStat = await lstat(candidate);
  } catch {
    return err(appError('not_found', 'Backup file not found'));
  }
  if (entryStat.isSymbolicLink()) {
    return err(appError('validation_failed', 'Backup path is not a regular file'));
  }
  if (entryStat.isDirectory()) {
    return err(appError('validation_failed', 'Backup path is not a regular file'));
  }
  if (!entryStat.isFile()) {
    return err(appError('validation_failed', 'Backup path is not a regular file'));
  }
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch {
    return err(appError('not_found', 'Backup file not found'));
  }
  let fileStat;
  try {
    fileStat = await stat(resolved);
  } catch {
    return err(appError('not_found', 'Backup file not found'));
  }
  if (!fileStat.isFile()) {
    return err(appError('validation_failed', 'Backup path is not a regular file'));
  }
  return ok({ path: resolved, dev: fileStat.dev, ino: fileStat.ino });
}

/**
 * Reopens the dump without following symlinks, verifies the inode is unchanged since validation,
 * and returns a file descriptor for streaming into pg_restore.
 */
export async function assertRestoreDumpStable(
  identity: RestoreDumpIdentity,
): Promise<Result<FileHandle, AppError>> {
  const noFollow = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(identity.path, noFollow);
  } catch (cause) {
    return err(
      appError(
        'validation_failed',
        cause instanceof Error ? cause.message : 'Backup path is not a regular file',
      ),
    );
  }
  try {
    const st = await handle.stat();
    if (st.dev !== identity.dev || st.ino !== identity.ino) {
      await handle.close();
      return err(appError('conflict', 'Backup file changed before restore'));
    }
    return ok(handle);
  } catch (cause) {
    await handle.close();
    return err(
      appError(
        'validation_failed',
        cause instanceof Error ? cause.message : 'Failed to verify backup file',
      ),
    );
  }
}
