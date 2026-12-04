// SPDX-License-Identifier: Apache-2.0
/**
 * Per-workspace database pipeline shared by `up` and `workspace init`: create the database,
 * provision its roles, read the migration state, take a dump only when a migration is pending, and
 * migrate. Every Flyway and backup container runs through `docker compose run --rm --no-deps`, so
 * nothing starts a second time and the owner credential stays in the compose environment.
 */

import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, type WorkspaceSlug } from '@ambrosio/schemas';

import type { CliContext } from '../context.js';
import { redactForCli } from '../output.js';

import {
  COMPOSE_CMD,
  composeArgs,
  dockerChildEnv,
  dockerCompose,
  FLYWAY_SERVICE,
  POSTGRES_SERVICE,
  runExec,
} from './infra-docker.js';
import {
  createPsqlTransport,
  ensureWorkspaceDatabase,
  provisionWorkspaceRoles,
  workspaceBackupDir,
  workspaceDatabaseName,
  type SqlTransport,
} from './infra-provision.js';
import { execTimeoutFromBudget, waitForPostgresHealthy } from './infra-shared.js';
import type { ComposeContext } from './infra-types.js';

// Default chosen: five dumps per workspace cover several bad migrations without filling the disk.
/** Dumps kept per workspace; older ones are deleted after a new dump succeeds. */
export const BACKUP_KEEP_PER_WORKSPACE = 5 as const;

// Default chosen: enough Flyway output to spot a failing migration without flooding the terminal.
const FLYWAY_LOG_TAIL_LINES = 80;
const BACKUP_SERVICE = 'backup' as const;

export function flywayJdbcUrl(database: string): string {
  return `jdbc:postgresql://${POSTGRES_SERVICE}:5432/${database}`;
}

/**
 * Reads `flyway info -outputType=json` output and reports whether any migration is pending. The
 * JSON document may be surrounded by banner lines, so the outermost braces are taken. Anything
 * that does not hold a `migrations` list is an error, so a state that cannot be read never lets a
 * migration run unprotected.
 */
export function flywayHasPending(stdout: string): Result<boolean, AppError> {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end < start) {
    return err(appError('external_failed', 'Flyway info output held no JSON document'));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return err(appError('external_failed', 'Flyway info output was not valid JSON'));
  }
  if (typeof parsed !== 'object' || parsed === null || !('migrations' in parsed)) {
    return err(appError('external_failed', 'Flyway info output held no migrations list'));
  }
  const migrations = (parsed as { readonly migrations: unknown }).migrations;
  if (!Array.isArray(migrations)) {
    return err(appError('external_failed', 'Flyway info migrations were not a list'));
  }
  let pending = false;
  for (const entry of migrations as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null || !('state' in entry)) {
      return err(appError('external_failed', 'Flyway info held a migration without a state'));
    }
    if ((entry as { readonly state: unknown }).state === 'Pending') {
      pending = true;
    }
  }
  return ok(pending);
}

function outputTail(stdout: string, stderr: string): string {
  const lines = `${stdout}\n${stderr}`
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(-FLYWAY_LOG_TAIL_LINES);
  return redactForCli(lines.join('\n'));
}

export type StartPostgresInput = {
  readonly ctx: CliContext;
  readonly compose: ComposeContext;
  readonly remainingMs: () => number;
  readonly dbUser: string;
};

/** Starts only the postgres service and waits until it accepts connections. */
export async function startPostgres(input: StartPostgresInput): Promise<Result<void, AppError>> {
  const budget = execTimeoutFromBudget(input.remainingMs);
  if (!budget.ok) {
    return budget;
  }
  const started = await dockerCompose(
    input.ctx,
    input.compose,
    ['up', '-d', POSTGRES_SERVICE],
    budget.value,
  );
  if (!started.ok) {
    return started;
  }
  if (started.value.exitCode !== 0) {
    return err(
      appError('external_failed', 'Failed to start the postgres service', {
        stderr: redactForCli(started.value.stderr),
      }),
    );
  }
  return waitForPostgresHealthy(input.ctx, input.compose, input.dbUser, input.remainingMs);
}

export type BackupFile = {
  readonly name: string;
};

/** Dumps of one database in a workspace backup directory, oldest first. */
export async function listWorkspaceBackups(
  directory: string,
  database: string,
): Promise<readonly BackupFile[]> {
  const prefix = `ambrosio-${database}-`;
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith('.dump'))
    .sort()
    .map((name) => ({ name }));
}

/** Deletes the oldest dumps beyond the retention count and returns the names it removed. */
export async function pruneWorkspaceBackups(
  directory: string,
  database: string,
  keep: number = BACKUP_KEEP_PER_WORKSPACE,
): Promise<Result<readonly string[], AppError>> {
  const files = await listWorkspaceBackups(directory, database);
  const surplus = files.slice(0, Math.max(0, files.length - keep));
  const removed: string[] = [];
  for (const file of surplus) {
    try {
      await rm(path.join(directory, file.name), { force: true });
      removed.push(file.name);
    } catch (cause) {
      return err(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to delete an old backup',
          { directory },
        ),
      );
    }
  }
  return ok(removed);
}

export type MigrateWorkspaceInput = {
  readonly ctx: CliContext;
  readonly compose: ComposeContext;
  readonly slug: WorkspaceSlug;
  readonly remainingMs: () => number;
};

export type WorkspaceMigrationReport = {
  readonly slug: WorkspaceSlug;
  readonly database: string;
  readonly pending: boolean;
  readonly backupDirectory?: string;
  readonly prunedBackups: readonly string[];
  readonly pruneWarning?: string;
};

async function flywayRun(
  input: MigrateWorkspaceInput,
  database: string,
  flywayArgs: readonly string[],
): Promise<
  Result<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>
> {
  const budget = execTimeoutFromBudget(input.remainingMs);
  if (!budget.ok) {
    return budget;
  }
  return runExec(input.ctx, {
    command: COMPOSE_CMD,
    args: composeArgs(input.compose.composeFile, [
      'run',
      '--rm',
      '--no-deps',
      '-e',
      `FLYWAY_URL=${flywayJdbcUrl(database)}`,
      FLYWAY_SERVICE,
      ...flywayArgs,
    ]),
    cwd: input.compose.composeDir,
    env: dockerChildEnv(input.ctx),
    timeoutMs: budget.value,
  });
}

/**
 * Migrates one workspace database. A dump is taken only when `flyway info` reports a pending
 * migration, into the workspace's own backup directory, and the migration does not run when the
 * dump fails.
 */
export async function migrateWorkspaceDatabase(
  input: MigrateWorkspaceInput,
): Promise<Result<WorkspaceMigrationReport, AppError>> {
  const database = workspaceDatabaseName(input.slug);
  const info = await flywayRun(input, database, ['info', '-outputType=json']);
  if (!info.ok) {
    return info;
  }
  if (info.value.exitCode !== 0) {
    return err(
      appError('external_failed', 'Flyway could not read the migration state', {
        exitCode: info.value.exitCode,
        log: outputTail(info.value.stdout, info.value.stderr),
      }),
    );
  }
  const pending = flywayHasPending(info.value.stdout);
  if (!pending.ok) {
    return pending;
  }

  let backupDirectory: string | undefined;
  let prunedBackups: readonly string[] = [];
  let pruneWarning: string | undefined;
  if (pending.value) {
    const directory = workspaceBackupDir(input.ctx.homeDir, input.slug);
    try {
      await mkdir(directory, { recursive: true, mode: HOME_DIR_MODE });
    } catch (cause) {
      return err(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to create the backup directory',
          { directory },
        ),
      );
    }
    const budget = execTimeoutFromBudget(input.remainingMs);
    if (!budget.ok) {
      return budget;
    }
    const dump = await runExec(input.ctx, {
      command: COMPOSE_CMD,
      args: composeArgs(input.compose.composeFile, [
        'run',
        '--rm',
        '--no-deps',
        '-e',
        `PGDATABASE=${database}`,
        BACKUP_SERVICE,
      ]),
      cwd: input.compose.composeDir,
      env: { ...dockerChildEnv(input.ctx), AMBROSIO_BACKUP_DIR: directory },
      timeoutMs: budget.value,
    });
    if (!dump.ok) {
      return dump;
    }
    if (dump.value.exitCode !== 0) {
      return err(
        appError(
          'external_failed',
          'The backup before the migration failed; nothing was migrated',
          {
            exitCode: dump.value.exitCode,
            log: outputTail(dump.value.stdout, dump.value.stderr),
          },
        ),
      );
    }
    backupDirectory = directory;
    const pruned = await pruneWorkspaceBackups(directory, database);
    if (pruned.ok) {
      prunedBackups = pruned.value;
    } else {
      pruneWarning = pruned.error.message;
    }
  }

  const migrate = await flywayRun(input, database, ['migrate']);
  if (!migrate.ok) {
    return migrate;
  }
  if (migrate.value.exitCode !== 0) {
    const log = outputTail(migrate.value.stdout, migrate.value.stderr);
    return err(
      appError('external_failed', 'Flyway migration failed', {
        exitCode: migrate.value.exitCode,
        log,
        hint: log.length > 0 ? `Flyway output:\n${log}` : undefined,
      }),
    );
  }
  return ok({
    slug: input.slug,
    database,
    pending: pending.value,
    ...(backupDirectory === undefined ? {} : { backupDirectory }),
    prunedBackups,
    ...(pruneWarning === undefined ? {} : { pruneWarning }),
  });
}

export type ProvisionAndMigrateInput = MigrateWorkspaceInput & {
  readonly sql?: SqlTransport;
};

/** Names the workspace in a pipeline failure so the caller can tell which database stopped `up`. */
function withSlug(slug: WorkspaceSlug, error: AppError): AppError {
  return appError(error.code, `Workspace ${slug}: ${error.message}`, {
    ...error.details,
    slug,
  });
}

/**
 * Runs the whole per-workspace pipeline in order: database and extensions, login roles and
 * keychain entries, then the migration with its conditional backup. The first failure stops the
 * pipeline and names the workspace.
 */
export async function provisionAndMigrateWorkspace(
  input: ProvisionAndMigrateInput,
): Promise<Result<WorkspaceMigrationReport, AppError>> {
  const sql = input.sql ?? createPsqlTransport(input.ctx, input.compose);
  const database = await ensureWorkspaceDatabase({ slug: input.slug, sql });
  if (!database.ok) {
    return err(withSlug(input.slug, database.error));
  }
  const roles = await provisionWorkspaceRoles({
    slug: input.slug,
    sql,
    secrets: input.ctx.secretStore(input.slug),
  });
  if (!roles.ok) {
    return err(withSlug(input.slug, roles.error));
  }
  const migrated = await migrateWorkspaceDatabase(input);
  if (!migrated.ok) {
    return err(withSlug(input.slug, migrated.error));
  }
  return migrated;
}
