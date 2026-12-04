// SPDX-License-Identifier: Apache-2.0
/** `status` command: Compose services, workspaces and server health. */

import type { AppError } from '@ambrosio/kernel';
import { appError } from '@ambrosio/kernel';
import {
  WorkspaceListResponse,
  compileValidator,
  type WorkspaceSummaryResponse,
} from '@ambrosio/schemas';

import type { CliContext } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { parseComposePsStdout } from './infra-compose-ps.js';
import { dockerCompose } from './infra-docker.js';
import { probePublicHealth, UP_HINT } from './infra-health.js';
import { resolveComposeContext } from './infra-repo-root.js';

const workspaceListValidator = compileValidator(WorkspaceListResponse);

type WorkspaceStatus =
  { readonly items: readonly WorkspaceSummaryResponse[] } | { readonly error: string };

/** Reads every workspace's state from the supervisor route of a reachable server. */
async function readWorkspaceStatus(ctx: CliContext): Promise<WorkspaceStatus> {
  const client = await ctx.client();
  if (!client.ok) {
    return { error: client.error.code };
  }
  const listed = await client.value.supervisor('GET', '/workspaces', {
    schema: workspaceListValidator,
  });
  if (!listed.ok) {
    return { error: listed.error.code };
  }
  return { items: listed.value.items };
}

/** Reports Compose, workspace and server status for human and JSON output. */
export async function cmdStatus(ctx: CliContext): Promise<void> {
  const composeResult = await resolveComposeContext(ctx);
  let composeRows = parseComposePsStdout('');
  let composeUnavailable: AppError | undefined;
  if (composeResult.ok) {
    const ps = await dockerCompose(ctx, composeResult.value, ['ps', '-a', '--format', 'json']);
    if (!ps.ok) {
      composeUnavailable = ps.error;
    } else if (ps.value.exitCode !== 0) {
      composeUnavailable = appError('unavailable', 'Compose status is unavailable', {
        stderr: ps.value.stderr,
      });
    } else {
      composeRows = parseComposePsStdout(ps.value.stdout);
    }
  } else {
    composeUnavailable = composeResult.error;
  }
  const probe = await probePublicHealth(ctx);
  const server =
    probe.kind === 'ok'
      ? {
          reachable: true,
          status: probe.value.status,
          schemaVersion: probe.value.schemaVersion,
          checks: probe.value.checks,
        }
      : probe.kind === 'reachable'
        ? { reachable: true, error: probe.error.code, httpStatus: probe.httpStatus }
        : probe.kind === 'configuration_error'
          ? { reachable: false, error: probe.error.code }
          : { reachable: false, error: 'unavailable' as const };
  const workspaces: WorkspaceStatus =
    probe.kind === 'ok' ? await readWorkspaceStatus(ctx) : { error: 'unavailable' };
  const compose =
    composeUnavailable !== undefined
      ? { services: composeRows, error: composeUnavailable.code }
      : { services: composeRows };
  const payload = { compose, workspaces, server };
  const unhealthy = probe.kind !== 'ok' || probe.value.status !== 'ok';
  const composeTable = renderTable(
    composeRows.map((r) => ({
      Service: r.service,
      State: r.state,
      Exit: r.exitCode === undefined ? '' : String(r.exitCode),
    })),
    [
      { header: 'Service', key: 'Service' },
      { header: 'State', key: 'State' },
      { header: 'Exit', key: 'Exit' },
    ],
    { useColor: ctx.output.useColor },
  );
  const composeLine =
    composeUnavailable !== undefined
      ? `Compose: unavailable (${composeUnavailable.code})`
      : undefined;
  const workspaceLines =
    'items' in workspaces
      ? [
          renderTable(
            workspaces.items.map((item) => ({
              Workspace: item.slug,
              Name: item.displayName,
              State: item.state,
              Default: item.isDefault ? 'yes' : '',
              Repos: String(item.repoCount),
            })),
            [
              { header: 'Workspace', key: 'Workspace' },
              { header: 'Name', key: 'Name' },
              { header: 'State', key: 'State' },
              { header: 'Default', key: 'Default' },
              { header: 'Repos', key: 'Repos' },
            ],
            { useColor: ctx.output.useColor },
          ),
        ]
      : [`Workspaces: unavailable (${workspaces.error})`];
  const serverLine =
    probe.kind === 'ok'
      ? `Server: ${probe.value.status} (schema ${probe.value.schemaVersion})`
      : probe.kind === 'reachable'
        ? `Server: reachable (${probe.error.code})`
        : probe.kind === 'configuration_error'
          ? `Server: misconfigured (${probe.error.code})`
          : `Server: unreachable`;
  const lines =
    composeLine === undefined
      ? [composeTable, ...workspaceLines, serverLine]
      : [composeLine, composeTable, ...workspaceLines, serverLine];
  ctx.output.success(payload, () => lines.join('\n'));
  if (unhealthy) {
    throw new CliExecutionError(
      appError('unavailable', 'Server is not healthy', { hint: UP_HINT }),
    );
  }
}
