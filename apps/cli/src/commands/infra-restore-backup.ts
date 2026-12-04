// SPDX-License-Identifier: Apache-2.0
/**
 * Safety backup before restore and restore confirmation helpers.
 */

import { constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, link, mkdir, open, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { CliContext } from '../context.js';
import { redactForCli } from '../output.js';
import { CliExecutionError } from '../program.js';

import { dockerCompose, POSTGRES_SERVICE } from './infra-docker.js';
import { processAlive, readServerPid } from './infra-server-process.js';
import type { ComposeContext, SafetyBackupResult } from './infra-types.js';
import { probePublicHealth } from './infra-health.js';
import { errnoCode } from './infra-shared.js';

// Default chosen: ten minutes covers a large pg_dump inside the database container.
const SAFETY_DUMP_TIMEOUT_MS = 600_000 as const;

/** Removes a dump file copied into the database container. */
export async function cleanupRemoteDump(
  ctx: CliContext,
  compose: ComposeContext,
  remotePath: string,
): Promise<Result<void, AppError>> {
  const removed = await dockerCompose(ctx, compose, [
    'exec',
    '-T',
    POSTGRES_SERVICE,
    'rm',
    '-f',
    remotePath,
  ]);
  if (!removed.ok) {
    return removed;
  }
  if (removed.value.exitCode !== 0) {
    return err(
      appError('external_failed', 'Failed to remove remote safety backup file', {
        remotePath,
        stderr: removed.value.stderr,
      }),
    );
  }
  return ok(undefined);
}

/** Adds container cleanup failure details to an error. */
export function attachCleanupFailure(
  error: AppError,
  remotePath: string,
  cleanup: Result<void, AppError>,
): AppError {
  if (cleanup.ok) {
    return error;
  }
  const cleanupDetail =
    cleanup.error.code === 'external_failed'
      ? { remoteCleanupFailed: remotePath, remoteCleanupStderr: cleanup.error.details?.stderr }
      : { remoteCleanupFailed: remotePath, remoteCleanupCode: cleanup.error.code };
  return appError(error.code, error.message, { ...error.details, ...cleanupDetail });
}

/** Writes a local safety copy of the database before destructive restore operations. */
export async function safetyBackup(
  ctx: CliContext,
  compose: ComposeContext,
  dbName: string,
  dbUser: string,
): Promise<Result<SafetyBackupResult, AppError>> {
  const backupsDir = path.join(ctx.homeDir, 'backups');
  try {
    await mkdir(backupsDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        redactForCli(cause instanceof Error ? cause.message : 'Failed to create backups directory'),
        { path: backupsDir },
      ),
    );
  }
  let dirStat: Stats;
  try {
    dirStat = await stat(backupsDir);
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to read backups directory',
      ),
    );
  }
  if (!dirStat.isDirectory()) {
    return err(appError('forbidden', 'Backups path is not a directory'));
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && dirStat.uid !== uid) {
    return err(appError('forbidden', 'Backups directory is not owned by the current user'));
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    try {
      await chmod(backupsDir, 0o700);
      dirStat = await stat(backupsDir);
    } catch (cause) {
      return err(
        appError(
          'forbidden',
          cause instanceof Error ? cause.message : 'Backups directory permissions are too open',
        ),
      );
    }
    if ((dirStat.mode & 0o777) !== 0o700) {
      return err(appError('forbidden', 'Backups directory permissions are too open'));
    }
  }
  const stamp = ctx.now.now().toISOString().replace(/[:.]/g, '-');
  const finalName = `safety-${stamp}.dump`;
  const finalPath = path.join(backupsDir, finalName);
  const tempPath = `${finalPath}.tmp`;
  const remotePath = `/tmp/ambrosio-safety-${stamp}.dump`;

  try {
    await stat(finalPath);
    return err(appError('conflict', 'Safety backup file already exists'));
  } catch (cause) {
    if (errnoCode(cause) !== 'ENOENT') {
      return err(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to check safety backup path',
        ),
      );
    }
  }

  try {
    const placeholder = await open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    await placeholder.close();
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to create safety backup temp file',
      ),
    );
  }

  const dump = await dockerCompose(
    ctx,
    compose,
    [
      'exec',
      '-T',
      POSTGRES_SERVICE,
      'pg_dump',
      '-U',
      dbUser,
      '-d',
      dbName,
      '-Fc',
      '-f',
      remotePath,
    ],
    SAFETY_DUMP_TIMEOUT_MS,
  );
  if (!dump.ok) {
    await rm(tempPath, { force: true });
    const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
    return err(attachCleanupFailure(dump.error, remotePath, cleanup));
  }
  if (dump.value.exitCode !== 0) {
    await rm(tempPath, { force: true });
    const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
    return err(
      attachCleanupFailure(
        appError('external_failed', 'Safety pg_dump failed', { stderr: dump.value.stderr }),
        remotePath,
        cleanup,
      ),
    );
  }

  const copy = await dockerCompose(
    ctx,
    compose,
    ['cp', `${POSTGRES_SERVICE}:${remotePath}`, tempPath],
    SAFETY_DUMP_TIMEOUT_MS,
  );
  if (!copy.ok) {
    await rm(tempPath, { force: true });
    const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
    return err(attachCleanupFailure(copy.error, remotePath, cleanup));
  }
  if (copy.value.exitCode !== 0) {
    await rm(tempPath, { force: true });
    const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
    return err(
      attachCleanupFailure(
        appError('external_failed', 'Failed to copy safety backup from container'),
        remotePath,
        cleanup,
      ),
    );
  }

  try {
    const handle = await open(tempPath, fsConstants.O_RDWR);
    try {
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    try {
      await link(tempPath, finalPath);
    } catch (linkCause) {
      if (errnoCode(linkCause) === 'EEXIST') {
        await rm(tempPath, { force: true });
        return err(appError('conflict', 'Safety backup file already exists'));
      }
      throw linkCause;
    }
    await unlink(tempPath);
  } catch (cause) {
    await rm(tempPath, { force: true });
    const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
    return err(
      attachCleanupFailure(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to finalise safety backup file',
        ),
        remotePath,
        cleanup,
      ),
    );
  }

  const cleanup = await cleanupRemoteDump(ctx, compose, remotePath);
  if (!cleanup.ok) {
    return ok({ path: finalPath, remoteCleanupWarning: remotePath });
  }

  return ok({ path: finalPath });
}

/** Reads interactive confirmation; non-TTY sessions must pass `--yes`. */
export async function confirmRestore(
  ctx: CliContext,
  yesFlag: boolean,
): Promise<Result<void, AppError>> {
  if (yesFlag) {
    return ok(undefined);
  }
  if (ctx.stdin === undefined || !ctx.stdin.isTTY) {
    return err(appError('precondition_failed', 'Restore requires --yes in non-interactive mode'));
  }
  const input = ctx.stdin;
  return new Promise((resolve) => {
    ctx.output.writeErr('Type yes to restore: ');
    let buf = '';
    const onData = (chunk: Buffer | string): void => {
      buf += chunk.toString();
      if (buf.includes('\n')) {
        cleanup();
        const answer = buf.trim().toLowerCase();
        if (answer !== 'yes') {
          resolve(err(appError('cancelled', 'Restore not confirmed')));
          return;
        }
        resolve(ok(undefined));
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolve(err(appError('cancelled', 'Restore not confirmed')));
    };
    function cleanup(): void {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      input.pause();
    }
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.resume();
  });
}

/** Refuses restore unless the public health probe reports the server is unreachable and no tracked pid listens. */
export async function assertServerStoppedForRestore(ctx: CliContext): Promise<void> {
  const probe = await probePublicHealth(ctx);
  if (probe.kind !== 'unreachable') {
    if (probe.kind === 'configuration_error') {
      throw new CliExecutionError(
        appError('precondition_failed', 'Stop the server before restore', {
          reason: probe.error.code,
        }),
      );
    }
    throw new CliExecutionError(appError('precondition_failed', 'Stop the server before restore'));
  }
  const pid = await readServerPid(ctx);
  if (pid !== undefined && (await processAlive(ctx, pid))) {
    throw new CliExecutionError(appError('precondition_failed', 'Stop the server before restore'));
  }
}
