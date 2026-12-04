// SPDX-License-Identifier: Apache-2.0
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import type { Database } from '../db-types.js';
import { PgSettingsRepository, PgWorkspaceRepository } from './platform-settings.js';
import { ownerTestDatabaseUrl } from './repository-db-test.js';

const databaseUrl = ownerTestDatabaseUrl() ?? process.env['AMBROSIO_TEST_DATABASE_URL'];

describe('PgSettingsRepository without a database', () => {
  it('refuses to write any layer other than personal', async () => {
    const repository = new PgSettingsRepository(null as unknown as Kysely<Database>);
    const result = await repository.upsertLayer('workspace', 'some.key', true, 'org');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });
});

describe.skipIf(!databaseUrl)('PgSettingsRepository and PgWorkspaceRepository', () => {
  it('upserts a workspace by slug idempotently', async () => {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      const workspaces = new PgWorkspaceRepository(handle.db);
      const slug = `repository-test-${Date.now()}`;
      const first = await workspaces.upsert({ slug, name: 'Repository test' });
      const second = await workspaces.upsert({ slug, name: 'Renamed' });
      expect(first.ok && second.ok && first.value.id === second.value.id).toBe(true);
      expect(second.ok && second.value.name).toBe('Repository test');

      const settings = new PgSettingsRepository(handle.db);
      if (!first.ok) {
        return;
      }
      await settings.upsertPersonal(first.value.id, 'ui.theme', 'dark');
      await settings.upsertPersonal(first.value.id, 'ui.theme', 'light');
      const listed = await settings.listForWorkspace(first.value.id);
      expect(listed.ok && listed.value).toEqual([
        { key: 'ui.theme', value: 'light', setByLayer: 'personal' },
      ]);
      await handle.db.deleteFrom('brain.workspace').where('id', '=', first.value.id).execute();
    } finally {
      await handle.close();
    }
  });
});
