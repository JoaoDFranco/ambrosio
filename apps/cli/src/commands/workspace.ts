// SPDX-License-Identifier: Apache-2.0
/**
 * `workspace` commands: provision a workspace locally and register it with the server, list the
 * registered workspaces, switch the default and open a workspace's admin console.
 */

import { realpath, stat } from 'node:fs/promises';

import { appError, type AppError, type Result } from '@ambrosio/kernel';
import {
  WorkspaceListResponse,
  WorkspaceSummaryResponse,
  compileValidator,
  type WorkspaceSlug,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import { validateWorkspaceSlug } from '../config.js';
import type { ApiClient } from '../client.js';
import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { dockerAvailable } from './infra-docker.js';
import { provisionAndMigrateWorkspace, startPostgres } from './infra-flyway.js';
import { probePublicHealth, UP_HINT } from './infra-health.js';
import { openWorkspaceConsole } from './infra.js';
import {
  buildRegistryEntry,
  ensureComposeEnvFile,
  ensureWorkspaceRoot,
  readWorkspaceRegistry,
  workspaceDatabaseName,
  writeWorkspaceRegistry,
} from './infra-provision.js';
import { resolveComposeContext } from './infra-repo-root.js';
import { throwOnErr } from './infra-shared.js';

// Default chosen: ten minutes covers a first-time image pull and migration on a laptop.
/** Wall-clock budget for `workspace init`. */
export const WORKSPACE_INIT_TIMEOUT_MS = 600_000 as const;

const DISPLAY_NAME_MAX = 80;
const GIT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

const summaryValidator = compileValidator(WorkspaceSummaryResponse);
const listValidator = compileValidator(WorkspaceListResponse);

type InitOptions = {
  readonly repos?: string;
  readonly gitEmail?: string;
  readonly displayName?: string;
};

function fail(error: AppError): never {
  throw new CliExecutionError(error);
}

function slugArgument(raw: string): WorkspaceSlug {
  return throwOnErr(validateWorkspaceSlug(raw));
}

function displayNameFor(slug: WorkspaceSlug, raw: string | undefined): string {
  const name = (raw ?? slug).trim();
  if (name.length === 0 || name.length > DISPLAY_NAME_MAX) {
    return fail(
      appError('validation_failed', `--display-name must be 1 to ${DISPLAY_NAME_MAX} characters`),
    );
  }
  return name;
}

function gitEmailFor(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const email = raw.trim();
  if (email.length < 3 || email.length > 254 || !GIT_EMAIL_PATTERN.test(email)) {
    return fail(appError('validation_failed', '--git-email must be an email address'));
  }
  return email;
}

async function reposDirectory(raw: string | undefined): Promise<readonly string[]> {
  if (raw === undefined) {
    return [];
  }
  try {
    const resolved = await realpath(raw);
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      return fail(appError('validation_failed', '--repos must be a directory', { path: raw }));
    }
    return [resolved];
  } catch (cause) {
    if (cause instanceof CliExecutionError) {
      throw cause;
    }
    return fail(appError('not_found', '--repos directory does not exist', { path: raw }));
  }
}

async function homeDefaultSlug(ctx: CliContext): Promise<Result<WorkspaceSlug, AppError>> {
  const cfg = await ctx.config();
  if (!cfg.ok) {
    return cfg;
  }
  return validateWorkspaceSlug(cfg.value.workspace);
}

/** Uses the home-config default workspace token for supervisor routes only. */
async function supervisorClient(ctx: CliContext): Promise<Result<ApiClient, AppError>> {
  const defaultSlug = await homeDefaultSlug(ctx);
  if (!defaultSlug.ok) {
    return defaultSlug;
  }
  return ctx.clientFor(defaultSlug.value);
}

/** Registers the workspace with a running server; returns false when no healthy server answers. */
async function registerWithServer(ctx: CliContext, slug: WorkspaceSlug): Promise<boolean> {
  const probe = await probePublicHealth(ctx);
  if (probe.kind === 'configuration_error') {
    throw new CliExecutionError(probe.error);
  }
  if (probe.kind !== 'ok' || probe.value.status !== 'ok') {
    return false;
  }
  const client = throwOnErr(await supervisorClient(ctx));
  const created = await client.supervisor('POST', '/workspaces', {
    body: { slug },
    schema: summaryValidator,
  });
  if (!created.ok && created.error.code !== 'conflict') {
    throw new CliExecutionError(
      appError(created.error.code, created.error.message, {
        ...created.error.details,
        hint: `The workspace is provisioned locally; run \`ambrosio workspace init ${slug}\` again to retry registration`,
      }),
    );
  }
  return true;
}

/** Provisions a workspace's database, roles, root and registry entry, then registers it with the server. */
export async function cmdWorkspaceInit(
  ctx: CliContext,
  rawSlug: string,
  options: InitOptions,
): Promise<void> {
  const slug = slugArgument(rawSlug);
  const displayName = displayNameFor(slug, options.displayName);
  const gitEmail = gitEmailFor(options.gitEmail);
  const repoRealpaths = await reposDirectory(options.repos);

  throwOnErr(await dockerAvailable(ctx));
  const cfg = throwOnErr(await ctx.config());
  const compose = throwOnErr(await resolveComposeContext(ctx));
  const registry = throwOnErr(await readWorkspaceRegistry(ctx.homeDir));
  if (repoRealpaths.length > 0) {
    const candidate = repoRealpaths[0];
    if (candidate === undefined) {
      fail(appError('validation_failed', 'Repository path is required'));
    }
    for (const entry of registry.workspaces) {
      if (entry.slug === slug) {
        continue;
      }
      if (
        entry.repoRealpaths.some((owned) => owned.replace(/\/+$/, '') === candidate.replace(/\/+$/, ''))
      ) {
        fail(
          appError('conflict', `Repository is already registered in workspace ${entry.slug}.`, {
            realpath: candidate,
            owner: entry.slug,
          }),
        );
      }
    }
  }
  const homeDefault = throwOnErr(validateWorkspaceSlug(cfg.workspace));
  const known = registry.workspaces.some((entry) => entry.slug === slug);
  if (
    known &&
    (options.repos !== undefined ||
      options.gitEmail !== undefined ||
      options.displayName !== undefined)
  ) {
    fail(
      appError(
        'validation_failed',
        'Cannot change repos, git email or display name for an existing workspace entry',
      ),
    );
  }
  if (known) {
    const probe = await probePublicHealth(ctx);
    if (probe.kind === 'ok' && probe.value.status === 'ok') {
      fail(
        appError('precondition_failed', 'Stop the server before reprovisioning a workspace', {
          hint: 'Run `ambrosio down` first so migrations never run beneath a live server',
        }),
      );
    }
  }

  const envSlug =
    registry.workspaces.length === 0 ? homeDefault : (registry.defaultSlug ?? homeDefault);
  throwOnErr(
    await ensureComposeEnvFile({
      composeDir: compose.composeDir,
      home: ctx.homeDir,
      databaseName: workspaceDatabaseName(envSlug),
      databasePort: cfg.database.port,
    }),
  );

  const deadlineEnd = ctx.now.now().getTime() + WORKSPACE_INIT_TIMEOUT_MS;
  const remainingMs = (): number => Math.max(0, deadlineEnd - ctx.now.now().getTime());
  throwOnErr(await startPostgres({ ctx, compose, remainingMs, dbUser: cfg.database.user }));

  let currentRegistry = registry;
  if (!known) {
    if (currentRegistry.workspaces.length === 0 && slug !== homeDefault) {
      throwOnErr(
        await provisionAndMigrateWorkspace({ ctx, compose, slug: homeDefault, remainingMs }),
      );
      throwOnErr(await ensureWorkspaceRoot(ctx.homeDir, homeDefault));
      const seedEntry = buildRegistryEntry({
        home: ctx.homeDir,
        slug: homeDefault,
        displayName: homeDefault,
        now: ctx.now.now(),
      });
      throwOnErr(
        await writeWorkspaceRegistry(ctx.homeDir, {
          version: 1,
          defaultSlug: homeDefault,
          workspaces: [seedEntry],
        }),
      );
      currentRegistry = throwOnErr(await readWorkspaceRegistry(ctx.homeDir));
    }
  }

  const report = throwOnErr(
    await provisionAndMigrateWorkspace({ ctx, compose, slug, remainingMs }),
  );
  const root = throwOnErr(await ensureWorkspaceRoot(ctx.homeDir, slug));

  if (!known) {
    const entry = buildRegistryEntry({
      home: ctx.homeDir,
      slug,
      displayName,
      gitEmail,
      repoRealpaths,
      now: ctx.now.now(),
    });
    throwOnErr(
      await writeWorkspaceRegistry(ctx.homeDir, {
        version: 1,
        defaultSlug: currentRegistry.defaultSlug ?? homeDefault,
        workspaces: [...currentRegistry.workspaces, entry],
      }),
    );
  }

  const registered = await registerWithServer(ctx, slug);
  const data = {
    slug,
    database: report.database,
    root,
    migrated: report.pending,
    alreadyRegisteredLocally: known,
    registered,
    ...(registered
      ? {}
      : {
          hint: 'Start the server with `ambrosio up`; it registers every provisioned workspace',
        }),
  };
  if (!registered) {
    ctx.output.writeErr(
      `Workspace ${slug} is provisioned but the server is not running (${UP_HINT}).\n`,
    );
  }
  ctx.output.success(data, () =>
    registered
      ? `workspace ${slug} is ready`
      : `workspace ${slug} is provisioned; start the server with \`ambrosio up\` to register it`,
  );
}

async function cmdWorkspaceList(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await supervisorClient(ctx));
  const listed = throwOnErr(
    await client.supervisor('GET', '/workspaces', { schema: listValidator }),
  );
  ctx.output.success(listed, () =>
    renderTable(
      listed.items.map((item) => ({
        slug: item.slug,
        name: item.displayName,
        default: item.isDefault ? 'yes' : '',
        state: item.state,
        repos: String(item.repoCount),
      })),
      [
        { header: 'Slug', key: 'slug' },
        { header: 'Name', key: 'name' },
        { header: 'Default', key: 'default' },
        { header: 'State', key: 'state' },
        { header: 'Repos', key: 'repos' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdWorkspaceSwitch(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = slugArgument(rawSlug);
  const client = throwOnErr(await supervisorClient(ctx));
  const summary = throwOnErr(
    await client.supervisor('POST', '/workspaces/{slug}/default', {
      params: { slug },
      schema: summaryValidator,
    }),
  );
  ctx.output.success(summary, () => `default workspace is now ${summary.slug}`);
}

async function cmdWorkspaceAdmin(ctx: CliContext, rawSlug: string): Promise<void> {
  const slug = slugArgument(rawSlug);
  await openWorkspaceConsole(ctx, slug, 'admin');
}

export const workspaceCommands: CommandModule = {
  name: 'workspace',
  register(program: Command, ctx: CliContext): void {
    const workspace = program.command('workspace').description('Manage workspaces');

    workspace
      .command('init')
      .description('Provision a workspace locally and register it with the server')
      .argument('<slug>', 'Workspace slug')
      .option('--repos <dir>', 'Directory that holds the workspace repositories')
      .option('--git-email <email>', 'Git identity email pinned to this workspace')
      .option('--display-name <text>', 'Human-readable workspace name')
      .action(async (slug: string, opts: InitOptions) => {
        await cmdWorkspaceInit(ctx, slug, opts);
      });

    workspace
      .command('list')
      .description('List registered workspaces')
      .action(async () => {
        await cmdWorkspaceList(ctx);
      });

    workspace
      .command('switch')
      .description('Make a workspace the default')
      .argument('<slug>', 'Workspace slug')
      .action(async (slug: string) => {
        await cmdWorkspaceSwitch(ctx, slug);
      });

    workspace
      .command('admin')
      .description('Open the admin console of a workspace in the browser')
      .argument('<slug>', 'Workspace slug')
      .action(async (slug: string) => {
        await cmdWorkspaceAdmin(ctx, slug);
      });
  },
};
