// SPDX-License-Identifier: Apache-2.0
// The database checks of server startup. Each check opens the `app` pool of one workspace, runs,
// and closes it, so nothing stays connected when a check fails.

import {
  PgSettingsRepository,
  PgWorkspaceRepository,
  checkSchemaVersion as readSchemaVersion,
  pingDatabase,
  readMaxConnections,
} from '@ambrosio/adapters/postgres';
import { err, ok, type Result } from '@ambrosio/kernel';
import { SETTINGS, settingDefault, validate } from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';
import type { CheckDatabase, CheckSchemaVersion } from '../startup.js';

import { withAppDatabase, type OpenPoolsInput } from './pools.js';
import type { AdapterSlots } from './slots.js';

export type StartupProbes = {
  readonly checkDatabase: CheckDatabase;
  readonly checkSchemaVersion: CheckSchemaVersion;
  /** The server's connection limit as the default workspace database reports it. */
  readonly maxConnections: (slug: string) => Promise<Result<number>>;
  /**
   * How many workspaces may hold open pools at once: the value the owner stored for the default
   * workspace, or the registry default while none is stored.
   */
  readonly maxActivePools: (slug: string) => Promise<Result<number>>;
};

const MAX_ACTIVE_POOLS_KEY = 'supervisor.maxActivePools' as const;

export function createStartupProbes(config: LoadedConfig, slots: AdapterSlots): StartupProbes {
  const inputFor = (slug: string): OpenPoolsInput => ({
    slug,
    config,
    secrets: slots.secretStore(slug, { platform: slots.platform, cwd: slots.cwd }),
    ...(slots.createPool === undefined ? {} : { createPool: slots.createPool }),
  });
  return {
    checkDatabase: (slug) => withAppDatabase(inputFor(slug), (database) => pingDatabase(database)),
    checkSchemaVersion: (slug) =>
      withAppDatabase(inputFor(slug), async (database) => {
        const status = await readSchemaVersion(database);
        return status.ok ? ok({ version: status.value.version }) : err(status.error);
      }),
    maxConnections: (slug) =>
      withAppDatabase(inputFor(slug), (database) => readMaxConnections(database)),
    maxActivePools: (slug) =>
      withAppDatabase(inputFor(slug), async (database) => {
        const workspaces = new PgWorkspaceRepository(database);
        const found = await workspaces.getBySlug(slug);
        if (!found.ok) {
          return found;
        }
        if (found.value === null) {
          return ok(settingDefault(MAX_ACTIVE_POOLS_KEY));
        }
        const rows = await new PgSettingsRepository(database).listForWorkspace(found.value.id);
        if (!rows.ok) {
          return rows;
        }
        const stored = rows.value.find((row) => row.key === MAX_ACTIVE_POOLS_KEY);
        const checked =
          stored === undefined ? null : validate(SETTINGS[MAX_ACTIVE_POOLS_KEY].schema, stored.value);
        return ok(checked?.ok === true ? checked.value : settingDefault(MAX_ACTIVE_POOLS_KEY));
      }),
  };
}
