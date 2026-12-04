// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { PgDreamDirtySet } from './dream-dirty-set-repo.js';
import { seedUnit, seedWorkspace } from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;

describe('PgDreamDirtySet argument checks', () => {
  it('refuses a unit id that is not a UUID', async () => {
    const result = await new PgDreamDirtySet().add(NO_TX, ['nope'], 'source_event');
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgDreamDirtySet', () => {
  const dirty = new PgDreamDirtySet();

  it('keeps one row when the same unit is added twice for the same reason', async () => {
    const rows = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'dirty'));
      await setLocalRole(tx, 'review');
      await dirty.add(tx, [unit.id, unit.id], 'source_event');
      await dirty.add(tx, [unit.id], 'source_event');
      await dirty.add(tx, [unit.id], 'contest_recheck');
      const stored = await sql<{ reason: string }>`
        SELECT reason FROM work.dream_dirty_unit WHERE unit_id = ${unit.id}::uuid ORDER BY reason
      `.execute(txOf(tx));
      return stored.rows.map((row) => row.reason);
    });
    expect(rows).toEqual(['contest_recheck', 'source_event']);
  });

  it('adds nothing for an empty list', async () => {
    const result = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      return dirty.add(tx, [], 'source_event');
    });
    expect(result.ok).toBe(true);
  });

  it('fails with a permission error on a pool other than review', async () => {
    const result = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'dirty'));
      await setLocalRole(tx, 'read');
      return dirty.add(tx, [unit.id], 'source_event');
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});
