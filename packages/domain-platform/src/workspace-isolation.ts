// SPDX-License-Identifier: Apache-2.0
// Pure workspace isolation rules: slug validation and the database, role, directory and keychain
// names derived from a slug so that two workspaces never share a boundary.

import { appError, err, invariant, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  SHELL_EXPORTS_DIR,
  WORKSPACE_SLUG_PATTERN,
  WORKSPACES_DIR,
  type WorkspaceRegistry,
  type WorkspaceSlug,
} from '@ambrosio/schemas';

const SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

/** Same shape the keychain adapter accepts for a secret name: dotted lower-case segments. */
const CREDENTIAL_KEY_REGEX = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

/** Prefix shared by the keychain service names of every workspace credential. */
export const WORKSPACE_KEYCHAIN_PREFIX = 'com.ambrosio.ws' as const;

const DATABASE_NAME_PREFIX = 'ambrosio_ws_' as const;
const LOGIN_ROLE_PREFIX = 'ws_' as const;

/** Group roles every workspace database owns; a login role is the slug plus one of these. */
export const DB_GROUP_ROLES = [
  'ingest',
  'dream',
  'review',
  'meta',
  'read',
  'eval',
  'privacy',
  'app',
  'sql_ro',
] as const;
export type DbGroupRole = (typeof DB_GROUP_ROLES)[number];

/** Accepts a workspace slug: lower-case letters, digits and dashes, 2 to 31 characters. */
export function validateWorkspaceSlug(raw: string): Result<WorkspaceSlug, AppError> {
  if (!SLUG_REGEX.test(raw)) {
    return err(
      appError(
        'validation_failed',
        'Workspace slug must be 2 to 31 characters of lower-case letters, digits and dashes, and must not start with a dash.',
        { slug: raw },
      ),
    );
  }
  return ok(raw);
}

function assertValidSlug(slug: WorkspaceSlug): void {
  invariant(SLUG_REGEX.test(slug), `workspace slug must be validated before use: ${slug}`);
}

/**
 * Maps dashes to underscores so the slug is a valid SQL identifier fragment. Slugs never contain
 * underscores, so two different slugs never map to the same value.
 */
export function sqlSafeSlug(slug: WorkspaceSlug): string {
  assertValidSlug(slug);
  return slug.replaceAll('-', '_');
}

/** Database that holds one workspace: `ambrosio_ws_<sql_slug>`. */
export function workspaceDatabaseName(slug: WorkspaceSlug): string {
  return `${DATABASE_NAME_PREFIX}${sqlSafeSlug(slug)}`;
}

/** Login role for one group role of one workspace: `ws_<sql_slug>_<role>`. */
export function workspaceLoginRole(slug: WorkspaceSlug, role: DbGroupRole): string {
  return `${LOGIN_ROLE_PREFIX}${sqlSafeSlug(slug)}_${role}`;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value.charAt(end - 1) === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

/** Root directory of one workspace under the Ambrosio home: `<home>/workspaces/<slug>`. */
export function workspaceRootPath(home: string, slug: WorkspaceSlug): string {
  assertValidSlug(slug);
  invariant(home.length > 0, 'home directory must not be empty');
  return `${trimTrailingSlashes(home)}/${WORKSPACES_DIR}/${slug}`;
}

/** Staged shell export file of one workspace: `<home>/exports/shell/<slug>.zsh`. */
export function shellExportPath(home: string, slug: WorkspaceSlug): string {
  assertValidSlug(slug);
  invariant(home.length > 0, 'home directory must not be empty');
  return `${trimTrailingSlashes(home)}/${SHELL_EXPORTS_DIR}/${slug}.zsh`;
}

/** Keychain service of one workspace credential: `com.ambrosio.ws.<slug>.<credential key>`. */
export function workspaceKeychainService(
  slug: WorkspaceSlug,
  credentialKey: string,
): Result<string, AppError> {
  assertValidSlug(slug);
  if (!CREDENTIAL_KEY_REGEX.test(credentialKey)) {
    return err(
      appError(
        'validation_failed',
        'Credential key must be dotted lower-case segments such as slack.token.',
        { credentialKey },
      ),
    );
  }
  return ok(`${WORKSPACE_KEYCHAIN_PREFIX}.${slug}.${credentialKey}`);
}

/**
 * Rejects a repository checkout that another workspace already owns. A workspace may list its own
 * checkout again; two workspaces may never share one.
 */
export function detectRepoCollision(
  registry: WorkspaceRegistry,
  slug: WorkspaceSlug,
  candidateRealpath: string,
): Result<void, AppError> {
  if (candidateRealpath.length === 0) {
    return err(appError('validation_failed', 'Repository path must not be empty.'));
  }
  const candidate = trimTrailingSlashes(candidateRealpath);
  for (const entry of registry.workspaces) {
    if (entry.slug === slug) {
      continue;
    }
    if (entry.repoRealpaths.some((owned) => trimTrailingSlashes(owned) === candidate)) {
      return err(
        appError('conflict', `Repository is already registered in workspace ${entry.slug}.`, {
          realpath: candidate,
          owner: entry.slug,
        }),
      );
    }
  }
  return ok(undefined);
}

/** Refuses a request whose route workspace differs from the workspace its token was issued for. */
export function assertSameWorkspace(
  tokenSlug: WorkspaceSlug,
  routeSlug: WorkspaceSlug,
): Result<void, AppError> {
  if (tokenSlug !== routeSlug) {
    return err(
      appError(
        'workspace_mismatch',
        'The session belongs to a different workspace than the request.',
        {
          tokenSlug,
          routeSlug,
        },
      ),
    );
  }
  return ok(undefined);
}
