// SPDX-License-Identifier: Apache-2.0
// Keychain access scoped to one workspace: every credential lives under a service name that
// carries the workspace slug, and the development environment fallback reads only variables that
// carry the same slug, so one workspace never sees another's credentials.

import { sqlSafeSlug, workspaceKeychainService } from '@ambrosio/domain-platform';
import { invariant } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import {
  createSecretStore,
  DEV_SECRET_ENV_PREFIX,
  type SecretStore,
  type SecretStoreOptions,
} from './keychain.js';

/** Prefix of the environment variables that the development fallback reads for one workspace. */
export function workspaceDevEnvPrefix(slug: WorkspaceSlug): string {
  return `${DEV_SECRET_ENV_PREFIX}WS_${sqlSafeSlug(slug).toUpperCase()}__`;
}

function scopeEnvKey(key: string, workspacePrefix: string): string {
  if (!key.startsWith(DEV_SECRET_ENV_PREFIX)) {
    return key;
  }
  return `${workspacePrefix}${key.slice(DEV_SECRET_ENV_PREFIX.length)}`;
}

/**
 * Builds a secret store whose entries live under `com.ambrosio.ws.<slug>.<name>`. Names must be
 * dotted lower-case segments; anything else fails with `validation_failed` before a process runs.
 * The development fallback, when enabled, reads `AMBROSIO_SECRET_WS_<SLUG>__<NAME>` (slug and name
 * upper-cased, dashes and dots as underscores; the double underscore cannot occur in a slug) and
 * never the unscoped variables.
 */
export function createWorkspaceSecretStore(
  slug: WorkspaceSlug,
  options: SecretStoreOptions,
): SecretStore {
  const workspacePrefix = workspaceDevEnvPrefix(slug);
  const serviceForName = (name: string): string => {
    const service = workspaceKeychainService(slug, name);
    invariant(service.ok, 'secret names are validated before a keychain service is derived');
    return service.value;
  };
  const readEnv = options.readEnv;
  if (options.devEnvFallback === true) {
    return createSecretStore({
      ...options,
      serviceForName,
      readEnv: (key) => options.readEnv(scopeEnvKey(key, workspacePrefix)),
    });
  }
  return createSecretStore({
    ...options,
    serviceForName,
    ...(readEnv === undefined
      ? {}
      : { readEnv: (key: string) => readEnv(scopeEnvKey(key, workspacePrefix)) }),
  });
}
