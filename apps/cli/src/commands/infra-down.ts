// SPDX-License-Identifier: Apache-2.0
/** `down` command: stop the server and Compose services. */

import { appError } from '@ambrosio/kernel';

import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import { dockerCompose } from './infra-docker.js';
import { resolveComposeContext } from './infra-repo-root.js';
import { removeBrowserOpenRedirectHome } from './infra-shared.js';
import { stopServerProcess } from './infra-server-process.js';

/** Stops the detached server and running Compose services. */
export async function cmdDown(ctx: CliContext): Promise<void> {
  const clearedRedirect = await removeBrowserOpenRedirectHome(ctx.homeDir);
  if (!clearedRedirect.ok) {
    throw new CliExecutionError(clearedRedirect.error);
  }
  const stop = await stopServerProcess(ctx);
  if (!stop.ok) {
    throw new CliExecutionError(stop.error);
  }
  const stoppedServer = stop.value;
  const composeResult = await resolveComposeContext(ctx);
  if (!composeResult.ok) {
    const details = {
      ...composeResult.error.details,
      ...(stoppedServer ? { serverStopped: true as const } : {}),
    };
    throw new CliExecutionError(
      appError(composeResult.error.code, composeResult.error.message, details),
    );
  }
  const compose = composeResult.value;
  const ps = await dockerCompose(ctx, compose, ['ps', '-q']);
  if (!ps.ok) {
    throw new CliExecutionError(ps.error);
  }
  if (ps.value.exitCode !== 0) {
    throw new CliExecutionError(
      appError('external_failed', 'Failed to read Compose status', { stderr: ps.value.stderr }),
    );
  }
  const hasCompose = ps.value.stdout
    .trim()
    .split('\n')
    .some((l) => l.trim().length > 0);
  if (!hasCompose && !stoppedServer) {
    ctx.output.success({ status: 'not running' }, () => 'not running');
    return;
  }
  const down = await dockerCompose(ctx, compose, ['stop']);
  if (!down.ok) {
    throw new CliExecutionError(down.error);
  }
  if (down.value.exitCode !== 0) {
    throw new CliExecutionError(
      appError('external_failed', 'Failed to stop Compose services', { stderr: down.value.stderr }),
    );
  }
  ctx.output.success({ status: 'stopped' }, () => 'stopped');
}
