// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';

import type { Logger } from '@ambrosio/app-kit';
import { EXPECTED_SCHEMA_VERSION as ADAPTERS_EXPECTED_SCHEMA_VERSION } from '@ambrosio/adapters/postgres';
import {
  appError,
  err,
  ok,
  toIso,
  type Clock,
  type ErrorCode,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { HOME_FILE_MODE, HomeConfig, WORKSPACES_DIR } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type { LoadedConfig } from './config.js';

export const EXPECTED_SCHEMA_VERSION = ADAPTERS_EXPECTED_SCHEMA_VERSION;

export const SESSION_TOKEN_BYTES = 32 as const;

export type StartupCheckName =
  'config' | 'home' | 'workspace_registry' | 'session_token' | 'database' | 'schema_version';

export type StartupCheck = {
  readonly name: StartupCheckName;
  readonly status: 'ok' | 'degraded' | 'down';
  readonly detail?: string;
};

export type StartupReport = {
  readonly startedAt: Iso8601;
  readonly schemaVersion: string | null;
  readonly checks: readonly StartupCheck[];
};

export type EnsureHomeLayout = (home: string) => Promise<Result<unknown>>;

export type AtomicWrite = (
  target: string,
  data: string | Uint8Array,
  options?: { mode?: number },
) => Promise<Result<void>>;

export type CheckDatabase = (slug: string) => Promise<Result<void>>;

export type CheckSchemaVersion = (slug: string) => Promise<Result<{ readonly version: string }>>;

export type WorkspaceRegistrySnapshot = {
  readonly defaultSlug: string | null;
  readonly slugs: readonly string[];
};

export type ListWorkspaces = () => Promise<Result<WorkspaceRegistrySnapshot>>;

/** Receives each workspace's fresh bearer token so the server can authenticate it. */
export type AcceptSessionToken = (slug: string, token: string) => void;

export type StartupDeps = {
  readonly config: LoadedConfig;
  readonly ensureHomeLayout: EnsureHomeLayout;
  readonly writeFileAtomic: AtomicWrite;
  readonly listWorkspaces: ListWorkspaces;
  readonly acceptSessionToken: AcceptSessionToken;
  readonly checkDatabase: CheckDatabase;
  readonly checkSchemaVersion: CheckSchemaVersion;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly clock: Clock;
  readonly logger: Logger;
};

const CHECK_ORDER: readonly StartupCheckName[] = [
  'config',
  'home',
  'workspace_registry',
  'session_token',
  'database',
  'schema_version',
];

function appendNotRunChecks(checks: StartupCheck[], after: StartupCheckName): void {
  const start = CHECK_ORDER.indexOf(after) + 1;
  for (let index = start; index < CHECK_ORDER.length; index += 1) {
    const name = CHECK_ORDER[index];
    if (name !== undefined) {
      checks.push({ name, status: 'down', detail: 'not run' });
    }
  }
}

function startupFailure(
  code: ErrorCode,
  message: string,
  checks: readonly StartupCheck[],
  details?: Record<string, unknown>,
): Result<StartupReport> {
  return err(appError(code, message, { ...details, checks }));
}

/** Runs fail-closed startup checks in a fixed order before the server listens. */
export async function runStartup(deps: StartupDeps): Promise<Result<StartupReport>> {
  const checks: StartupCheck[] = [];
  const startedAt = toIso(deps.clock.now());
  let schemaVersion: string | null = null;

  if (!Value.Check(HomeConfig, deps.config.config)) {
    checks.push({ name: 'config', status: 'down', detail: 'invalid' });
    appendNotRunChecks(checks, 'config');
    return startupFailure('validation_failed', 'Loaded configuration is invalid', checks);
  }
  checks.push({ name: 'config', status: 'ok' });
  deps.logger.info('startup check passed', { check: 'config' });

  const homeResult = await deps.ensureHomeLayout(deps.config.home);
  if (!homeResult.ok) {
    checks.push({
      name: 'home',
      status: 'down',
      detail: homeResult.error.message,
    });
    appendNotRunChecks(checks, 'home');
    return startupFailure(
      'precondition_failed',
      homeResult.error.message,
      checks,
      homeResult.error.details,
    );
  }
  checks.push({ name: 'home', status: 'ok' });
  deps.logger.info('startup check passed', { check: 'home' });

  const registry = await deps.listWorkspaces();
  if (!registry.ok) {
    checks.push({
      name: 'workspace_registry',
      status: 'down',
      detail: registry.error.message,
    });
    appendNotRunChecks(checks, 'workspace_registry');
    return startupFailure(
      registry.error.code,
      registry.error.message,
      checks,
      registry.error.details,
    );
  }
  const { defaultSlug, slugs } = registry.value;
  if (defaultSlug === null || !slugs.includes(defaultSlug)) {
    const detail = 'No default workspace is registered';
    checks.push({ name: 'workspace_registry', status: 'down', detail });
    appendNotRunChecks(checks, 'workspace_registry');
    return startupFailure('precondition_failed', detail, checks);
  }
  checks.push({ name: 'workspace_registry', status: 'ok', detail: `${slugs.length} workspaces` });
  deps.logger.info('startup check passed', { check: 'workspace_registry' });

  const tokens = new Map<string, string>();
  for (const slug of slugs) {
    const tokenMaterial = deps.randomBytes(SESSION_TOKEN_BYTES);
    const token = Buffer.from(tokenMaterial).toString('base64url');
    const written = await deps.writeFileAtomic(
      path.join(deps.config.home, WORKSPACES_DIR, slug, 'session-token'),
      `${token}\n`,
      { mode: HOME_FILE_MODE },
    );
    if (!written.ok) {
      checks.push({
        name: 'session_token',
        status: 'down',
        detail: `${slug}: ${written.error.message}`,
      });
      appendNotRunChecks(checks, 'session_token');
      return startupFailure(written.error.code, written.error.message, checks, {
        ...written.error.details,
        slug,
      });
    }
    tokens.set(slug, token);
  }
  for (const [slug, token] of tokens) {
    deps.acceptSessionToken(slug, token);
  }
  checks.push({ name: 'session_token', status: 'ok', detail: 'created' });
  deps.logger.info('startup check passed', { check: 'session_token' });

  for (const slug of slugs) {
    const database = await deps.checkDatabase(slug);
    if (!database.ok) {
      checks.push({
        name: 'database',
        status: 'down',
        detail: `${slug}: ${database.error.message}`,
      });
      appendNotRunChecks(checks, 'database');
      return startupFailure(database.error.code, database.error.message, checks, {
        ...database.error.details,
        slug,
      });
    }
  }
  checks.push({ name: 'database', status: 'ok' });
  deps.logger.info('startup check passed', { check: 'database' });

  for (const slug of slugs) {
    const schema = await deps.checkSchemaVersion(slug);
    if (!schema.ok) {
      checks.push({
        name: 'schema_version',
        status: 'down',
        detail: `${slug}: ${schema.error.message}`,
      });
      if (schema.error.code === 'schema_mismatch') {
        const expected =
          typeof schema.error.details?.['expected'] === 'string'
            ? schema.error.details['expected']
            : EXPECTED_SCHEMA_VERSION;
        const actual = schema.error.details?.['actual'];
        return startupFailure(
          'schema_mismatch',
          `Database schema version of workspace ${slug} does not match. Run Flyway via 'ambrosio up'; see docs/runbooks/schema-mismatch.md.`,
          checks,
          { expected, actual, slug },
        );
      }
      return startupFailure(schema.error.code, schema.error.message, checks, {
        ...schema.error.details,
        slug,
      });
    }
    if (slug === defaultSlug) {
      schemaVersion = schema.value.version;
    }
  }
  checks.push({ name: 'schema_version', status: 'ok' });
  deps.logger.info('startup check passed', { check: 'schema_version' });

  return ok({
    startedAt,
    schemaVersion,
    checks,
  });
}
