// SPDX-License-Identifier: Apache-2.0
/**
 * Public health probing for infrastructure commands.
 */

import path from 'node:path';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  HealthResponse,
  validate,
  workspaceApiPath,
  type HealthResponse as HealthResponseType,
} from '@ambrosio/schemas';

import type { CliContext } from '../context.js';

import { processAlive } from './infra-server-process.js';
import type { PublicHealthProbe } from './infra-types.js';

function hasErrnoCode(value: unknown): value is NodeJS.ErrnoException {
  return typeof value === 'object' && value !== null && 'code' in value;
}

/** Collects the error and every nested cause so a connection refusal buried in a fetch failure is found. */
function errnoChain(error: unknown): NodeJS.ErrnoException[] {
  const chain: NodeJS.ErrnoException[] = [];
  const seen = new Set<unknown>();
  let node: unknown = error;
  while (node !== undefined && node !== null && !seen.has(node)) {
    seen.add(node);
    if (hasErrnoCode(node)) {
      chain.push(node);
    }
    node = typeof node === 'object' ? (node as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

export const UP_HINT = 'is the server running? try `ambrosio up`';
const HEALTH_POLL_INTERVAL_MS = 500;

export type { PublicHealthProbe };

/** Probes the public health endpoint and distinguishes unreachable hosts from live servers. */
export async function probePublicHealth(ctx: CliContext): Promise<PublicHealthProbe> {
  const baseResult = await ctx.resolvedServerBase();
  if (!baseResult.ok) {
    return { kind: 'configuration_error', error: baseResult.error };
  }
  const slugResult = await ctx.workspace();
  if (!slugResult.ok) {
    return { kind: 'configuration_error', error: slugResult.error };
  }
  const url = new URL(workspaceApiPath(slugResult.value, '/health'), `${baseResult.value}/`);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 30_000);
  try {
    const response = await ctx.fetch(url, { signal: controller.signal, redirect: 'manual' });
    if (!response.ok) {
      return {
        kind: 'reachable',
        httpStatus: response.status,
        error: appError('unavailable', 'Server health check failed', { hint: UP_HINT }),
      };
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return {
        kind: 'reachable',
        error: appError('schema_mismatch', 'Health response was not JSON'),
      };
    }
    const parsed = validate(HealthResponse, json);
    if (!parsed.ok) {
      return {
        kind: 'reachable',
        error: appError('schema_mismatch', 'Health response failed validation'),
      };
    }
    return { kind: 'ok', value: parsed.value };
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'AbortError') {
      return {
        kind: 'reachable',
        error: appError('timeout', 'Health request timed out'),
      };
    }
    if (errnoChain(cause).some((node) => node.code === 'ECONNREFUSED')) {
      return { kind: 'unreachable' };
    }
    return {
      kind: 'reachable',
      error: appError('unavailable', 'Server health probe failed', { hint: UP_HINT }),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Returns validated health when the server answers successfully; otherwise a typed error. */
export async function fetchPublicHealth(
  ctx: CliContext,
): Promise<Result<HealthResponseType, AppError>> {
  const probe = await probePublicHealth(ctx);
  if (probe.kind === 'ok') {
    return ok(probe.value);
  }
  if (probe.kind === 'unreachable') {
    return err(appError('unavailable', 'Server is not reachable', { hint: UP_HINT }));
  }
  if (probe.kind === 'configuration_error') {
    return err(probe.error);
  }
  return err(probe.error);
}

/** Polls public health until ok or the wall-clock budget expires. */
export async function pollHealthUntilOk(
  ctx: CliContext,
  remainingMs: () => number,
  serverPid?: number,
): Promise<Result<HealthResponseType, AppError>> {
  const logHint =
    serverPid !== undefined
      ? `server logs may be in ${path.join(ctx.homeDir, 'logs', 'server-start.log')}`
      : undefined;
  for (;;) {
    if (serverPid !== undefined && !(await processAlive(ctx, serverPid))) {
      return err(
        appError('external_failed', 'Server process exited before becoming healthy', {
          hint: logHint,
        }),
      );
    }
    const health = await fetchPublicHealth(ctx);
    if (health.ok && health.value.status === 'ok') {
      return health;
    }
    if (remainingMs() <= 0) {
      return err(
        appError('timeout', 'Timed out waiting for server health', {
          hint: logHint,
        }),
      );
    }
    await ctx.sleep(HEALTH_POLL_INTERVAL_MS);
  }
}
