// SPDX-License-Identifier: Apache-2.0
/**
 * Local infrastructure commands: Docker Compose lifecycle, backups, browser open and restore.
 */

import { chmod, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  BackupResponse,
  ExchangeTokenResponse,
  HOME_FILE_MODE,
  compileValidator,
  type WorkspaceSlug,
} from '@ambrosio/schemas';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { cmdDown } from './infra-down.js';
import { openerChildEnv, runExec } from './infra-docker.js';
import { fetchPublicHealth, probePublicHealth, UP_HINT } from './infra-health.js';
import { cmdRestore } from './infra-restore-cmd.js';
import {
  BROWSER_EXCHANGE_FRAGMENT_KEY,
  BROWSER_OPEN_REDIRECT_CLEANUP_DELAY_MS,
  BROWSER_OPEN_REDIRECT_FILE,
  removeBrowserOpenRedirectHome,
  throwOnErr,
} from './infra-shared.js';
import { cmdStatus } from './infra-status.js';
import { cmdUp } from './infra-up.js';

export type { ComposeContext, PublicHealthProbe, SafetyBackupResult } from './infra-types.js';
export { probePublicHealth } from './infra-health.js';
export {
  resolveServerLauncherPath,
  serverEntryAvailable,
  startServerProcess,
  stopServerProcess,
} from './infra-server-process.js';
export { safetyBackup } from './infra-restore-backup.js';
export { DEFAULT_COMPOSE_FILE, resolveComposeContext } from './infra-repo-root.js';
export { UP_TIMEOUT_MS } from './infra-up.js';
export {
  BACKUP_KEEP_PER_WORKSPACE,
  flywayHasPending,
  migrateWorkspaceDatabase,
  provisionAndMigrateWorkspace,
  pruneWorkspaceBackups,
} from './infra-flyway.js';
export { BROWSER_OPEN_REDIRECT_FILE } from './infra-shared.js';

const backupResponseValidator = compileValidator(BackupResponse);
const exchangeTokenValidator = compileValidator(ExchangeTokenResponse);

function openRedirectHtml(browserUrl: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><title>Ambrosio sign-in</title></head>
<body><script>location.replace(${JSON.stringify(browserUrl)});</script></body></html>
`;
}

/** Writes a 0600 redirect page under the home directory using a temp file and rename. */
export async function writeBrowserOpenRedirect(
  homeDir: string,
  browserUrl: string,
): Promise<Result<string, AppError>> {
  const finalPath = path.join(homeDir, BROWSER_OPEN_REDIRECT_FILE);
  const tempPath = `${finalPath}.tmp`;
  try {
    await writeFile(tempPath, openRedirectHtml(browserUrl), {
      encoding: 'utf8',
      mode: HOME_FILE_MODE,
    });
    await chmod(tempPath, HOME_FILE_MODE);
    await rename(tempPath, finalPath);
    return ok(finalPath);
  } catch (cause) {
    await rm(tempPath, { force: true });
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to write browser open redirect',
      ),
    );
  }
}

/** Resolves the platform browser launcher (macOS `open`, Linux `xdg-open`); other platforms have none. */
export function browserOpenerForPlatform(platform: NodeJS.Platform):
  | {
      readonly command: string;
      readonly args: readonly string[];
    }
  | undefined {
  if (platform === 'darwin') {
    return { command: 'open', args: [] };
  }
  if (platform === 'linux') {
    return { command: 'xdg-open', args: [] };
  }
  return undefined;
}

/** Console page to open for a workspace; the empty page is the workspace home. */
export type ConsolePage = '' | 'admin';

/**
 * Opens a workspace console in the browser. A one-time exchange token is requested from the
 * workspace's own route and travels only in the URL fragment of a private redirect page, so it
 * never reaches argv, the output or the logs.
 */
export async function openWorkspaceConsole(
  ctx: CliContext,
  slug: WorkspaceSlug,
  page: ConsolePage,
): Promise<void> {
  const cleared = await removeBrowserOpenRedirectHome(ctx.homeDir);
  if (!cleared.ok) {
    throw new CliExecutionError(cleared.error);
  }
  const health = await fetchPublicHealth(ctx);
  if (!health.ok) {
    if (health.error.code !== 'unavailable') {
      throw new CliExecutionError(health.error);
    }
    throw new CliExecutionError(
      appError('unavailable', 'Server is not reachable', { hint: UP_HINT }),
    );
  }
  if (health.value.status === 'down') {
    throw new CliExecutionError(
      appError('unavailable', 'Server is not healthy', { hint: UP_HINT }),
    );
  }
  const base = throwOnErr(await ctx.resolvedServerBase());
  const client = throwOnErr(await ctx.clientFor(slug));
  const exchange = throwOnErr(
    await client.request('POST', '/session/exchange-token', { schema: exchangeTokenValidator }),
  );
  const publicUrl = `${base}/ws/${slug}/${page}`;
  const browserUrl = `${publicUrl}#${BROWSER_EXCHANGE_FRAGMENT_KEY}=${encodeURIComponent(exchange.exchangeToken)}`;
  const opener = browserOpenerForPlatform(ctx.platform);
  const manual = (warning: string | undefined): void => {
    ctx.output.success(
      {
        url: publicUrl,
        workspace: slug,
        browser: false,
        ...(warning === undefined ? {} : { warning }),
      },
      () =>
        [
          `No browser could be opened. Open ${publicUrl} in a browser and run this command again from a desktop session to sign in.`,
          ...(warning === undefined
            ? []
            : [`warning: could not remove browser redirect at ${warning}`]),
        ].join('\n'),
    );
  };
  if (opener === undefined) {
    manual(undefined);
    return;
  }
  const redirectPath = throwOnErr(await writeBrowserOpenRedirect(ctx.homeDir, browserUrl));
  const openResult = await runExec(ctx, {
    command: opener.command,
    args: [...opener.args, redirectPath],
    cwd: ctx.homeDir,
    env: openerChildEnv(ctx),
    timeoutMs: 15_000,
  });
  const launched = openResult.ok && openResult.value.exitCode === 0;
  if (launched) {
    await ctx.sleep(BROWSER_OPEN_REDIRECT_CLEANUP_DELAY_MS);
  }
  const cleanup = await removeBrowserOpenRedirectHome(ctx.homeDir);
  const redirectWarning =
    cleanup.ok === false
      ? typeof cleanup.error.details?.['path'] === 'string'
        ? cleanup.error.details['path']
        : redirectPath
      : undefined;
  if (!launched) {
    manual(redirectWarning);
    return;
  }
  ctx.output.success(
    {
      url: publicUrl,
      workspace: slug,
      browser: true,
      ...(redirectWarning !== undefined ? { warning: redirectWarning } : {}),
    },
    () => {
      const lines = [`opened ${publicUrl}`];
      if (redirectWarning !== undefined) {
        lines.push(`warning: could not remove browser redirect at ${redirectWarning}`);
      }
      return lines.join('\n');
    },
  );
}

async function cmdOpen(ctx: CliContext): Promise<void> {
  const slug = throwOnErr(await ctx.workspace());
  await openWorkspaceConsole(ctx, slug, '');
}

async function cmdBackup(ctx: CliContext): Promise<void> {
  const clientResult = await ctx.client();
  if (!clientResult.ok) {
    const probe = await probePublicHealth(ctx);
    if (probe.kind === 'unreachable') {
      throw new CliExecutionError(
        appError('unavailable', 'Server is not reachable', { hint: UP_HINT }),
      );
    }
    throw new CliExecutionError(clientResult.error);
  }
  const client = clientResult.value;
  const created = await client.request('POST', '/backups', {
    body: {},
    schema: backupResponseValidator,
  });
  if (!created.ok) {
    const needsBackupRoute =
      created.error.code === 'not_found' || created.error.code === 'unsupported';
    if (needsBackupRoute) {
      throw new CliExecutionError(
        appError(created.error.code, created.error.message, {
          ...created.error.details,
          hint: 'The server does not provide POST /backups; upgrade the server package.',
        }),
      );
    }
    throw new CliExecutionError(created.error);
  }
  const value = created.value;
  if (value === undefined) {
    throw new CliExecutionError(appError('external_failed', 'Backup response was empty'));
  }
  const lines = [`path: ${value.path}`, `id: ${value.id}`, `createdAt: ${value.createdAt}`];
  ctx.output.success(value, () => lines.join('\n'));
}

function registerInfraCommands(program: Command, ctx: CliContext): void {
  program
    .command('up')
    .description('Start local infrastructure and the server')
    .option('--dev', 'Start the server in watch mode')
    .option('--oss-demo', 'Serve the two demo workspaces; no key, token or account is needed')
    .action(async (opts: { dev?: boolean; ossDemo?: boolean }) => {
      await cmdUp(ctx, Boolean(opts.dev), Boolean(opts.ossDemo));
    });

  program
    .command('down')
    .description('Stop the server and Compose services')
    .action(async () => {
      await cmdDown(ctx);
    });

  program
    .command('status')
    .description('Show Compose, migration and server status')
    .action(async () => {
      await cmdStatus(ctx);
    });

  program
    .command('open')
    .description('Open the workspace console in a browser')
    .action(async () => {
      await cmdOpen(ctx);
    });

  program
    .command('backup')
    .description('Create a database backup via the API')
    .action(async () => {
      await cmdBackup(ctx);
    });

  program
    .command('restore')
    .description('Restore a database backup while the server is stopped')
    .argument('<file>', 'Path to a pg_dump custom-format file')
    .option('--yes', 'Confirm restore without prompting', false)
    .action(async (file: string, opts: { yes?: boolean }) => {
      await cmdRestore(ctx, file, Boolean(opts.yes));
    });
}

export const infraCommands: CommandModule = {
  name: 'infra',
  register(program: Command, ctx: CliContext): void {
    registerInfraCommands(program, ctx);
  },
};
