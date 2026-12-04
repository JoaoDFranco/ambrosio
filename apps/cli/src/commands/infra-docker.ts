// SPDX-License-Identifier: Apache-2.0
/**
 * Docker Compose exec helpers shared by infrastructure commands.
 */

import { LINUX_SECRET_TOOL_ENV_KEYS } from '@ambrosio/adapters/secrets';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { CliContext, ExecOutput, ExecRequest } from '../context.js';
import { execSupportsStdinFile } from '../exec.js';

import type { ComposeContext } from './infra-types.js';

export const COMPOSE_CMD = 'docker' as const;
export const EXEC_TIMEOUT_MS = 120_000 as const;
export const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
export const POSTGRES_SERVICE = 'postgres' as const;
export const FLYWAY_SERVICE = 'flyway' as const;

/** Builds `docker compose -f <file> …` argument lists. */
export function composeArgs(composeFile: string, subcommand: readonly string[]): readonly string[] {
  return ['compose', '-f', composeFile, ...subcommand];
}

/** Minimal PATH and HOME for non-Docker child processes such as kill and ps. */
export function minimalChildEnv(ctx: CliContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const pathEnv = ctx.env['PATH'];
  if (pathEnv !== undefined) {
    env.PATH = pathEnv;
  }
  const home = ctx.env['HOME'];
  if (home !== undefined) {
    env.HOME = home;
  }
  return env;
}

/** Docker Compose child environment with AMBROSIO_HOME and Compose-related variables. */
export function dockerChildEnv(ctx: CliContext): NodeJS.ProcessEnv {
  const env = minimalChildEnv(ctx);
  env.AMBROSIO_HOME = ctx.homeDir;
  for (const [key, value] of Object.entries(ctx.env)) {
    if (
      value !== undefined &&
      (key.startsWith('DOCKER_') || key.startsWith('COMPOSE_') || key === 'DOCKER_HOST')
    ) {
      env[key] = value;
    }
  }
  return env;
}

/** Display and desktop session variables for macOS and Linux browser launchers. */
export function openerChildEnv(ctx: CliContext): NodeJS.ProcessEnv {
  const env = minimalChildEnv(ctx);
  for (const key of [
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE',
    'XAUTHORITY',
  ]) {
    const value = ctx.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Environment for the detached server launcher: the home layout path, the compose file, and the
 * session variables the Linux keychain tool needs, so the server reads the workspace role
 * credentials `up` stored.
 */
export function serverLauncherEnv(ctx: CliContext): NodeJS.ProcessEnv {
  const env = minimalChildEnv(ctx);
  env.AMBROSIO_HOME = ctx.homeDir;
  for (const key of LINUX_SECRET_TOOL_ENV_KEYS) {
    const value = ctx.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  const composeFile = ctx.env['AMBROSIO_COMPOSE_FILE'];
  if (composeFile !== undefined) {
    env.AMBROSIO_COMPOSE_FILE = composeFile;
  }
  return env;
}

/** Runs an external program through the injected exec runner with default timeouts. */
export async function runExec(
  ctx: CliContext,
  req: Omit<ExecRequest, 'timeoutMs' | 'maxBufferBytes'> & {
    readonly timeoutMs?: number;
    readonly maxBufferBytes?: number;
  },
): Promise<Result<ExecOutput, AppError>> {
  if (
    (req.stdinFilePath !== undefined || req.stdinFileDescriptor !== undefined) &&
    !execSupportsStdinFile(ctx.exec)
  ) {
    return err(appError('unsupported', 'Exec runner does not stream stdin files'));
  }
  return ctx.exec({
    ...req,
    timeoutMs: req.timeoutMs ?? EXEC_TIMEOUT_MS,
    maxBufferBytes: req.maxBufferBytes ?? EXEC_MAX_BUFFER,
  });
}

/** Runs a docker compose subcommand against a resolved Compose file. */
export async function dockerCompose(
  ctx: CliContext,
  compose: ComposeContext,
  subcommand: readonly string[],
  timeoutMs?: number,
): Promise<Result<ExecOutput, AppError>> {
  return runExec(ctx, {
    command: COMPOSE_CMD,
    args: composeArgs(compose.composeFile, subcommand),
    cwd: compose.composeDir,
    env: dockerChildEnv(ctx),
    timeoutMs,
  });
}

/** Returns whether the docker CLI is present and responds to version. */
export async function dockerAvailable(ctx: CliContext): Promise<Result<void, AppError>> {
  const result = await runExec(ctx, {
    command: COMPOSE_CMD,
    args: ['version'],
    cwd: ctx.homeDir,
    env: dockerChildEnv(ctx),
    timeoutMs: 15_000,
  });
  if (!result.ok) {
    return err(appError('unavailable', 'Docker is not available'));
  }
  if (result.value.exitCode !== 0) {
    return err(appError('unavailable', 'Docker is not available'));
  }
  return ok(undefined);
}
