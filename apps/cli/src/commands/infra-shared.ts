// SPDX-License-Identifier: Apache-2.0
/** Shared helpers for infrastructure command modules. */

import { rm } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { BROWSER_EXCHANGE_FRAGMENT_KEY } from '@ambrosio/schemas';

import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import { dockerCompose, EXEC_TIMEOUT_MS, POSTGRES_SERVICE } from './infra-docker.js';
import type { ComposeContext } from './infra-types.js';

export { BROWSER_EXCHANGE_FRAGMENT_KEY };

/** Local redirect page the CLI passes to the browser opener instead of putting the token on argv. */
export const BROWSER_OPEN_REDIRECT_FILE = 'browser-open.html' as const;

// Default chosen: two seconds lets a cold browser read the redirect page before unlink.
export const BROWSER_OPEN_REDIRECT_CLEANUP_DELAY_MS = 2_000 as const;

/** Removes the browser-open redirect page from the home directory (ignores ENOENT). */
export function removeBrowserOpenRedirectHome(homeDir: string): Promise<Result<void, AppError>> {
  const redirectPath = path.join(homeDir, BROWSER_OPEN_REDIRECT_FILE);
  return rm(redirectPath, { force: true })
    .then(() => ok(undefined))
    .catch((cause) => {
      const code = errnoCode(cause);
      if (code === 'ENOENT') {
        return ok(undefined);
      }
      return err(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to remove browser open redirect',
          { path: redirectPath },
        ),
      );
    });
}

/** Reads `errno` from a thrown Node.js error when present. */
export function errnoCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** Throws `CliExecutionError` when a command `Result` is not ok. */
export function throwOnErr<T>(result: Result<T, AppError>): T {
  if (!result.ok) {
    throw new CliExecutionError(result.error);
  }
  return result.value;
}

/** Returns a positive timeout ms from a restore or up wall-clock budget. */
export function execTimeoutFromBudget(remainingMs: () => number): Result<number, AppError> {
  const left = remainingMs();
  if (left <= 0) {
    return err(appError('timeout', 'Operation timed out'));
  }
  return ok(Math.max(1, left));
}

/** Caps a Compose poll exec to EXEC_TIMEOUT_MS and the remaining budget. */
export function pollComposeTimeoutMs(remainingMs: () => number): Result<number, AppError> {
  const budget = execTimeoutFromBudget(remainingMs);
  if (!budget.ok) {
    return budget;
  }
  return ok(Math.min(EXEC_TIMEOUT_MS, budget.value));
}

/** Waits until PostgreSQL accepts connections inside Compose. */
export async function waitForPostgresHealthy(
  ctx: CliContext,
  compose: ComposeContext,
  dbUser: string,
  remainingMs: () => number,
): Promise<Result<void, AppError>> {
  for (;;) {
    const left = remainingMs();
    if (left <= 0) {
      return err(appError('timeout', 'Timed out waiting for PostgreSQL'));
    }
    const pollTimeout = Math.min(EXEC_TIMEOUT_MS, Math.max(1, left));
    const ready = await dockerCompose(
      ctx,
      compose,
      ['exec', '-T', POSTGRES_SERVICE, 'pg_isready', '-U', dbUser],
      pollTimeout,
    );
    if (ready.ok && ready.value.exitCode === 0) {
      return ok(undefined);
    }
    if (remainingMs() <= 0) {
      return err(appError('timeout', 'Timed out waiting for PostgreSQL'));
    }
    await ctx.sleep(500);
  }
}

/** Builds human-mode hints that always mention the safety backup path. */
export function restoreFailureHint(safetyPath: string, extra?: string): string {
  const base = `safety backup kept at ${safetyPath}`;
  return extra === undefined || extra.length === 0 ? base : `${base}; ${extra}`;
}
