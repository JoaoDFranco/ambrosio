// SPDX-License-Identifier: Apache-2.0
/** `restore` command: destructive pg_restore with a local safety backup. */

import { appError } from '@ambrosio/kernel';

import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import {
  COMPOSE_CMD,
  composeArgs,
  dockerChildEnv,
  dockerCompose,
  POSTGRES_SERVICE,
  runExec,
} from './infra-docker.js';
import { resolveComposeContext } from './infra-repo-root.js';
import { assertRestoreDumpStable, resolveRestorePath } from './infra-restore-path.js';
import {
  assertServerStoppedForRestore,
  confirmRestore,
  safetyBackup,
} from './infra-restore-backup.js';
import {
  execTimeoutFromBudget,
  restoreFailureHint,
  throwOnErr,
  waitForPostgresHealthy,
} from './infra-shared.js';

// Default chosen: ten minutes covers a large local restore on a laptop.
const RESTORE_TIMEOUT_MS = 600_000 as const;

/** Restores a pg_dump custom-format file while the server is stopped. */
export async function cmdRestore(ctx: CliContext, file: string, yes: boolean): Promise<void> {
  const dumpIdentity = throwOnErr(await resolveRestorePath(file));
  await assertServerStoppedForRestore(ctx);
  throwOnErr(await confirmRestore(ctx, yes));
  const cfg = throwOnErr(await ctx.config());
  const compose = throwOnErr(await resolveComposeContext(ctx));
  const deadlineEnd = ctx.now.now().getTime() + RESTORE_TIMEOUT_MS;
  const remainingMs = (): number => Math.max(0, deadlineEnd - ctx.now.now().getTime());
  const pgBudget = throwOnErr(execTimeoutFromBudget(remainingMs));
  const upPg = throwOnErr(
    await dockerCompose(ctx, compose, ['up', '-d', POSTGRES_SERVICE], pgBudget),
  );
  if (upPg.exitCode !== 0) {
    throw new CliExecutionError(
      appError('external_failed', 'Failed to start PostgreSQL for restore', {
        stderr: upPg.stderr,
      }),
    );
  }
  throwOnErr(await waitForPostgresHealthy(ctx, compose, cfg.database.user, remainingMs));
  // The prompt may have waited a long time: a server started meanwhile must stop the destructive restore.
  await assertServerStoppedForRestore(ctx);
  const safety = throwOnErr(await safetyBackup(ctx, compose, cfg.database.name, cfg.database.user));
  const dumpHandle = throwOnErr(await assertRestoreDumpStable(dumpIdentity));
  let restore;
  try {
    restore = await runExec(ctx, {
      command: COMPOSE_CMD,
      args: composeArgs(compose.composeFile, [
        'exec',
        '-T',
        POSTGRES_SERVICE,
        'pg_restore',
        '--clean',
        '--if-exists',
        '--single-transaction',
        '-U',
        cfg.database.user,
        '-d',
        cfg.database.name,
      ]),
      cwd: compose.composeDir,
      env: dockerChildEnv(ctx),
      stdinFileDescriptor: dumpHandle.fd,
      timeoutMs: throwOnErr(execTimeoutFromBudget(remainingMs)),
    });
  } finally {
    await dumpHandle.close();
  }
  if (!restore.ok) {
    const restoreHint =
      restore.error.code === 'timeout'
        ? 'pg_restore may still be running in the database container; run `docker compose stop postgres` before `ambrosio up`'
        : undefined;
    throw new CliExecutionError(
      appError(restore.error.code, restore.error.message, {
        ...restore.error.details,
        safetyBackup: safety.path,
        remoteCleanupWarning: safety.remoteCleanupWarning,
        hint: restoreFailureHint(safety.path, restoreHint),
      }),
    );
  }
  if (restore.value.exitCode !== 0) {
    throw new CliExecutionError(
      appError('external_failed', 'pg_restore failed', {
        safetyBackup: safety.path,
        remoteCleanupWarning: safety.remoteCleanupWarning,
        hint: restoreFailureHint(safety.path),
        stderr: restore.value.stderr,
      }),
    );
  }
  ctx.output.success(
    {
      restored: dumpIdentity.path,
      safetyBackup: safety.path,
      ...(safety.remoteCleanupWarning !== undefined
        ? { remoteCleanupWarning: safety.remoteCleanupWarning }
        : {}),
    },
    () => `restored ${dumpIdentity.path}`,
  );
}
