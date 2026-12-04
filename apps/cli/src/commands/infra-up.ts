// SPDX-License-Identifier: Apache-2.0
/** `up` command: Compose, per-workspace provisioning and migration, and detached server start. */

import { mkdir } from 'node:fs/promises';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, type WorkspaceSlug } from '@ambrosio/schemas';

import { validateWorkspaceSlug, type HomeConfigData } from '../config.js';
import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import { dockerAvailable } from './infra-docker.js';
import {
  provisionAndMigrateWorkspace,
  startPostgres,
  type WorkspaceMigrationReport,
} from './infra-flyway.js';
import { pollHealthUntilOk, probePublicHealth, UP_HINT } from './infra-health.js';
import {
  buildRegistryEntry,
  ensureComposeEnvFile,
  ensureWorkspaceRoot,
  readWorkspaceRegistry,
  workspaceDatabaseName,
  writeWorkspaceRegistry,
} from './infra-provision.js';
import { resolveComposeContext } from './infra-repo-root.js';
import {
  pidLooksLikeAmbrosioServer,
  processAlive,
  readServerPid,
  serverEntryAvailable,
  startServerProcess,
  stopServerProcess,
  unlinkServerPidFile,
} from './infra-server-process.js';
import { throwOnErr } from './infra-shared.js';
import { describeOssDemo, ossDemoSummary } from './up-oss-demo.js';

// Default chosen: ten minutes covers slow image pulls and first-time migration on a laptop.
/** Wall-clock budget for `up` (Compose, Flyway and health polling). */
export const UP_TIMEOUT_MS = 600_000 as const;

async function ensureAmbrosioHome(homeDir: string): Promise<Result<void, AppError>> {
  try {
    await mkdir(homeDir, { recursive: true, mode: HOME_DIR_MODE });
    return ok(undefined);
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to create Ambrosio home directory',
      ),
    );
  }
}

type UpWorkspaces = {
  /** Workspaces to provision and migrate, the default first. */
  readonly slugs: readonly WorkspaceSlug[];
  /** Set when the registry is empty: the default workspace the home config names. */
  readonly seedDefault?: WorkspaceSlug;
};

/**
 * Lists the workspaces `up` brings up: every registry entry that is not archived, the default
 * first. An empty registry yields the default workspace of the home config, which `up` registers
 * once its database is migrated.
 */
async function workspacesToBringUp(
  ctx: CliContext,
  cfg: HomeConfigData,
): Promise<Result<UpWorkspaces, AppError>> {
  const registry = await readWorkspaceRegistry(ctx.homeDir);
  if (!registry.ok) {
    return registry;
  }
  const entries = registry.value.workspaces.filter((entry) => entry.state !== 'archived');
  if (registry.value.workspaces.length === 0) {
    const seed = validateWorkspaceSlug(cfg.workspace);
    if (!seed.ok) {
      return seed;
    }
    return ok({ slugs: [seed.value], seedDefault: seed.value });
  }
  const defaultSlug = registry.value.defaultSlug;
  const ordered = [...entries].sort((a, b) =>
    a.slug === defaultSlug ? -1 : b.slug === defaultSlug ? 1 : 0,
  );
  return ok({ slugs: ordered.map((entry) => entry.slug) });
}

async function registerSeedDefault(
  ctx: CliContext,
  slug: WorkspaceSlug,
): Promise<Result<void, AppError>> {
  const root = await ensureWorkspaceRoot(ctx.homeDir, slug);
  if (!root.ok) {
    return root;
  }
  const entry = buildRegistryEntry({
    home: ctx.homeDir,
    slug,
    displayName: slug,
    now: ctx.now.now(),
  });
  return writeWorkspaceRegistry(ctx.homeDir, {
    version: 1,
    defaultSlug: slug,
    workspaces: [entry],
  });
}

/** Starts local infrastructure and the Ambrosio server process. */
export async function cmdUp(ctx: CliContext, dev: boolean, ossDemo = false): Promise<void> {
  throwOnErr(await ensureAmbrosioHome(ctx.homeDir));
  throwOnErr(await dockerAvailable(ctx));
  const initialProbe = await probePublicHealth(ctx);
  if (initialProbe.kind === 'configuration_error') {
    throw new CliExecutionError(initialProbe.error);
  }
  if (initialProbe.kind === 'ok' && initialProbe.value.status === 'ok') {
    ctx.output.success({ status: 'already running' }, () => 'already running');
    return;
  }
  const deadlineEnd = ctx.now.now().getTime() + UP_TIMEOUT_MS;
  const remainingMs = (): number => Math.max(0, deadlineEnd - ctx.now.now().getTime());
  const existingPid = await readServerPid(ctx);
  const trackedPidAlive =
    existingPid !== undefined &&
    (await processAlive(ctx, existingPid)) &&
    (await pidLooksLikeAmbrosioServer(ctx, existingPid));
  if (!trackedPidAlive) {
    const foreignListener =
      (initialProbe.kind === 'ok' && initialProbe.value.status !== 'ok') ||
      initialProbe.kind === 'reachable';
    if (foreignListener) {
      const details: Record<string, unknown> = {};
      if (initialProbe.kind === 'ok') {
        details.healthStatus = initialProbe.value.status;
      } else if (initialProbe.kind === 'reachable') {
        details.error = initialProbe.error.code;
        if (initialProbe.httpStatus !== undefined) {
          details.httpStatus = initialProbe.httpStatus;
        }
      }
      throw new CliExecutionError(
        appError(
          'precondition_failed',
          'A server is already answering on the configured port',
          details,
        ),
      );
    }
  }
  if (existingPid !== undefined && (await processAlive(ctx, existingPid))) {
    if (await pidLooksLikeAmbrosioServer(ctx, existingPid)) {
      throw new CliExecutionError(
        appError('precondition_failed', 'Ambrosio server is running but not healthy', {
          pid: existingPid,
          healthStatus: initialProbe.kind === 'ok' ? initialProbe.value.status : initialProbe.kind,
          hint: 'Run `ambrosio down` first so migrations never run beneath a live server',
        }),
      );
    }
    throwOnErr(await unlinkServerPidFile(ctx));
  }
  const cfg = throwOnErr(await ctx.config());
  const compose = throwOnErr(await resolveComposeContext(ctx));
  throwOnErr(serverEntryAvailable(compose, dev));
  const workspaces = throwOnErr(await workspacesToBringUp(ctx, cfg));
  const defaultSlug = workspaces.seedDefault ?? workspaces.slugs[0];
  if (defaultSlug === undefined) {
    throw new CliExecutionError(
      appError('precondition_failed', 'The workspace registry holds no workspace to bring up', {
        hint: 'Run `ambrosio workspace init <slug>` to create one',
      }),
    );
  }
  throwOnErr(
    await ensureComposeEnvFile({
      composeDir: compose.composeDir,
      home: ctx.homeDir,
      databaseName: workspaceDatabaseName(defaultSlug),
      databasePort: cfg.database.port,
    }),
  );
  throwOnErr(await startPostgres({ ctx, compose, remainingMs, dbUser: cfg.database.user }));
  const reports: WorkspaceMigrationReport[] = [];
  for (const slug of workspaces.slugs) {
    const report = await provisionAndMigrateWorkspace({ ctx, compose, slug, remainingMs });
    if (!report.ok) {
      throw new CliExecutionError(report.error);
    }
    throwOnErr(await ensureWorkspaceRoot(ctx.homeDir, slug));
    reports.push(report.value);
  }
  if (workspaces.seedDefault !== undefined) {
    throwOnErr(await registerSeedDefault(ctx, workspaces.seedDefault));
  }
  const serverStart = await startServerProcess(ctx, compose, dev, ossDemo);
  if (!serverStart.ok) {
    throw new CliExecutionError(serverStart.error);
  }
  const ready = await pollHealthUntilOk(ctx, remainingMs, serverStart.value);
  if (!ready.ok) {
    const stop = await stopServerProcess(ctx);
    if (!stop.ok) {
      throw new CliExecutionError(
        appError(ready.error.code, ready.error.message, {
          ...ready.error.details,
          serverStopFailed: stop.error.code,
          hint: `A server process group may still be running; try \`ambrosio down\`; ${UP_HINT}`,
        }),
      );
    }
    throw new CliExecutionError(ready.error);
  }
  const demo = ossDemo ? ossDemoSummary() : undefined;
  ctx.output.success(
    {
      status: 'running',
      dev,
      workspaces: reports.map((report) => ({
        slug: report.slug,
        database: report.database,
        migrated: report.pending,
        backupDirectory: report.backupDirectory,
      })),
      ...(demo === undefined ? {} : { ossDemo: demo }),
    },
    () => {
      const base = dev ? 'development server running' : 'server running';
      return demo === undefined ? base : describeOssDemo(base, demo);
    },
  );
}
