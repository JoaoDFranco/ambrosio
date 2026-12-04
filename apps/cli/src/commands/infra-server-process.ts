// SPDX-License-Identifier: Apache-2.0
/**
 * Detached Ambrosio server process lifecycle (start, stop, pid file).
 */

import { existsSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { CliContext } from '../context.js';

import { minimalChildEnv, runExec, serverLauncherEnv } from './infra-docker.js';
import { errnoCode } from './infra-shared.js';
import type { ComposeContext } from './infra-types.js';

export const SERVER_PID_FILE = 'server.pid' as const;
export const SERVER_STOP_TERM_WAIT_MS = 10_000 as const;
/** Exit code from `start-server-detached.mjs` when the server entry file is missing. */
export const SERVER_LAUNCHER_EXIT_NO_ENTRY = 2 as const;

/** Returns whether the Ambrosio server entry the detached launcher would use is present. */
export function serverEntryAvailable(
  compose: ComposeContext,
  dev: boolean,
): Result<void, AppError> {
  if (compose.repoRoot === undefined) {
    return err(
      appError('precondition_failed', 'Ambrosio server checkout not found', {
        composeFile: compose.composeFile,
      }),
    );
  }
  const repoRoot = compose.repoRoot;
  if (dev) {
    const srcMain = path.join(repoRoot, 'apps', 'server', 'src', 'main.ts');
    if (!existsSync(srcMain)) {
      return err(
        appError('precondition_failed', 'Ambrosio server dev entry is not available', {
          path: srcMain,
          hint: 'Server dev entry not found. Add apps/server/src/main.ts, or build and use production `ambrosio up`.',
        }),
      );
    }
    return ok(undefined);
  }
  const distMain = path.join(repoRoot, 'apps', 'server', 'dist', 'main.js');
  if (!existsSync(distMain)) {
    return err(
      appError('precondition_failed', 'Ambrosio server build output is not available', {
        path: distMain,
        hint: 'Server build output not found at apps/server/dist/main.js. Build the server package or use `ambrosio up --dev`.',
      }),
    );
  }
  return ok(undefined);
}

/** Removes the server pid file, ignoring ENOENT only. */
export async function unlinkServerPidFile(ctx: CliContext): Promise<Result<void, AppError>> {
  const pidPath = path.join(ctx.homeDir, SERVER_PID_FILE);
  try {
    await unlink(pidPath);
    return ok(undefined);
  } catch (cause) {
    if (errnoCode(cause) === 'ENOENT') {
      return ok(undefined);
    }
    return err(appError('external_failed', 'Failed to remove server pid file', { path: pidPath }));
  }
}

/** Resolves the detached server launcher beside the CLI bundle or sources. */
export function resolveServerLauncherPath(
  moduleUrl: string = import.meta.url,
): Result<string, AppError> {
  const candidates = [
    fileURLToPath(new URL('../start-server-detached.mjs', moduleUrl)),
    fileURLToPath(new URL('./start-server-detached.mjs', moduleUrl)),
    fileURLToPath(new URL('../start-server-detached.js', moduleUrl)),
    fileURLToPath(new URL('./start-server-detached.js', moduleUrl)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return ok(candidate);
    }
  }
  return err(appError('precondition_failed', 'Server launcher not found'));
}

/** Starts the Ambrosio server detached and records its process group in the home pid file. */
export async function startServerProcess(
  ctx: CliContext,
  compose: ComposeContext,
  dev: boolean,
  ossDemo = false,
): Promise<Result<number, AppError>> {
  if (compose.repoRoot === undefined) {
    return err(
      appError('precondition_failed', 'Ambrosio server checkout not found', {
        composeFile: compose.composeFile,
      }),
    );
  }
  const launcher = resolveServerLauncherPath();
  if (!launcher.ok) {
    return launcher;
  }
  const entry = serverEntryAvailable(compose, dev);
  if (!entry.ok) {
    return entry;
  }
  const result = await runExec(ctx, {
    command: process.execPath,
    args: [
      launcher.value,
      '--',
      compose.repoRoot,
      ctx.homeDir,
      dev ? 'true' : 'false',
      SERVER_PID_FILE,
      ...(ossDemo ? ['oss-demo'] : []),
    ],
    cwd: compose.repoRoot,
    env: {
      ...serverLauncherEnv(ctx),
      AMBROSIO_COMPOSE_FILE: compose.composeFile,
    },
    timeoutMs: 30_000,
  });
  if (!result.ok) {
    return result;
  }
  if (result.value.exitCode !== 0) {
    const noEntry = result.value.exitCode === SERVER_LAUNCHER_EXIT_NO_ENTRY;
    return err(
      appError(
        noEntry ? 'precondition_failed' : 'external_failed',
        noEntry ? 'Ambrosio server entry is not available' : 'Failed to start server process',
        {
          stderr: result.value.stderr,
          ...(noEntry
            ? {
                hint: 'Server build output not found at apps/server/dist/main.js. Build the server package or use `ambrosio up --dev`.',
              }
            : {}),
        },
      ),
    );
  }
  try {
    const pidRaw = await readFile(path.join(ctx.homeDir, SERVER_PID_FILE), 'utf8');
    const pid = Number.parseInt(pidRaw.trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      return err(appError('external_failed', 'Server pid file is invalid'));
    }
    return ok(pid);
  } catch {
    return err(appError('external_failed', 'Server pid file missing after start'));
  }
}

/** Returns whether the process id still exists (single process, not the group). */
export async function processAlive(ctx: CliContext, pid: number): Promise<boolean> {
  const probe = await runExec(ctx, {
    command: 'kill',
    args: ['-0', String(pid)],
    cwd: ctx.homeDir,
    env: minimalChildEnv(ctx),
    timeoutMs: 5_000,
  });
  return probe.ok && probe.value.exitCode === 0;
}

/** Returns whether any process in the recorded group is still running. */
export async function processGroupAlive(ctx: CliContext, pid: number): Promise<boolean> {
  const probe = await runExec(ctx, {
    command: 'kill',
    args: ['-0', `-${String(pid)}`],
    cwd: ctx.homeDir,
    env: minimalChildEnv(ctx),
    timeoutMs: 5_000,
  });
  return probe.ok && probe.value.exitCode === 0;
}

/** Checks the process command line for an Ambrosio server entry. */
export async function pidLooksLikeAmbrosioServer(ctx: CliContext, pid: number): Promise<boolean> {
  const probe = await runExec(ctx, {
    command: 'ps',
    args: ['-p', String(pid), '-o', 'command='],
    cwd: ctx.homeDir,
    env: minimalChildEnv(ctx),
    timeoutMs: 5_000,
  });
  if (!probe.ok || probe.value.exitCode !== 0) {
    return false;
  }
  const line = probe.value.stdout.trim();
  return line.includes('@ambrosio/server') || line.includes('apps/server');
}

/** Reads the detached server pid from the home directory, if present and valid. */
export async function readServerPid(ctx: CliContext): Promise<number | undefined> {
  const pidPath = path.join(ctx.homeDir, SERVER_PID_FILE);
  let raw: string;
  try {
    raw = await readFile(pidPath, 'utf8');
  } catch {
    return undefined;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    return undefined;
  }
  return pid;
}

/** Stops the detached server process group recorded in the home pid file. */
export async function stopServerProcess(ctx: CliContext): Promise<Result<boolean, AppError>> {
  const pidPath = path.join(ctx.homeDir, SERVER_PID_FILE);
  let raw: string;
  try {
    raw = await readFile(pidPath, 'utf8');
  } catch {
    return ok(false);
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    const cleared = await unlinkServerPidFile(ctx);
    if (!cleared.ok) {
      return cleared;
    }
    return ok(false);
  }
  if (!(await processAlive(ctx, pid))) {
    const cleared = await unlinkServerPidFile(ctx);
    if (!cleared.ok) {
      return cleared;
    }
    return ok(false);
  }
  if (!(await pidLooksLikeAmbrosioServer(ctx, pid))) {
    const cleared = await unlinkServerPidFile(ctx);
    if (!cleared.ok) {
      return cleared;
    }
    return ok(false);
  }
  const term = await runExec(ctx, {
    command: 'kill',
    args: ['-TERM', `-${String(pid)}`],
    cwd: ctx.homeDir,
    env: minimalChildEnv(ctx),
    timeoutMs: 10_000,
  });
  if (!term.ok) {
    return term;
  }
  if (term.value.exitCode !== 0) {
    return err(
      appError('external_failed', 'Failed to stop server process', { stderr: term.value.stderr }),
    );
  }
  const graceEnd = ctx.now.now().getTime() + SERVER_STOP_TERM_WAIT_MS;
  const graceSteps = Math.ceil(SERVER_STOP_TERM_WAIT_MS / 200);
  for (let step = 0; step < graceSteps; step += 1) {
    if (!(await processGroupAlive(ctx, pid))) {
      break;
    }
    if (ctx.now.now().getTime() >= graceEnd) {
      break;
    }
    await ctx.sleep(200);
  }
  if (await processGroupAlive(ctx, pid)) {
    const kill = await runExec(ctx, {
      command: 'kill',
      args: ['-KILL', `-${String(pid)}`],
      cwd: ctx.homeDir,
      env: minimalChildEnv(ctx),
      timeoutMs: 5_000,
    });
    if (!kill.ok) {
      return kill;
    }
    if (kill.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'Failed to stop server process', { stderr: kill.value.stderr }),
      );
    }
  }
  const cleared = await unlinkServerPidFile(ctx);
  if (!cleared.ok) {
    return cleared;
  }
  return ok(true);
}
