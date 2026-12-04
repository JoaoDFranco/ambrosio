// SPDX-License-Identifier: Apache-2.0
// Pure plan of the database login roles that belong to one workspace. The provisioner reads it to
// create the roles and the keychain entries; the connection pools read the same names back, so
// the two sides cannot drift apart.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { WORKSPACE_SLUG_PATTERN } from '../v2/workspace-supervisor-schemas';

/** The nine runtime roles of the role matrix; each workspace gets one login per entry. */
export const WORKSPACE_LOGIN_ROLES = [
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
export type WorkspaceLoginRole = (typeof WORKSPACE_LOGIN_ROLES)[number];

export type WorkspaceRolePlanEntry = {
  readonly role: WorkspaceLoginRole;
  /** Login role created in the cluster: `ws_<sql slug>_<role>`. */
  readonly loginName: string;
  /** The one runtime role the login role is a member of: `ambrosio_<role>`. */
  readonly inherits: string;
  /** Keychain secret that holds the login's password: `db.role.<role without underscores>`. */
  readonly credentialName: string;
};

const SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

/**
 * Role names are SQL identifiers, so the dashes a slug may hold become underscores. A slug never
 * contains an underscore, which keeps two different slugs from mapping to the same name.
 */
function sqlSlug(slug: string): string {
  return slug.replaceAll('-', '_');
}

/** Returns the login role, inherited runtime role and keychain secret of every role of a workspace. */
export function workspaceRolePlan(
  slug: string,
): Result<readonly WorkspaceRolePlanEntry[], AppError> {
  if (!SLUG_REGEX.test(slug)) {
    return err(
      appError(
        'validation_failed',
        'Workspace slug must be 2 to 31 characters of lower-case letters, digits and dashes, and must not start with a dash.',
        { slug },
      ),
    );
  }
  const prefix = `ws_${sqlSlug(slug)}`;
  return ok(
    WORKSPACE_LOGIN_ROLES.map((role): WorkspaceRolePlanEntry => ({
      role,
      loginName: `${prefix}_${role}`,
      inherits: `ambrosio_${role}`,
      credentialName: `db.role.${role.replaceAll('_', '')}`,
    })),
  );
}
