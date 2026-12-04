// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { PgEntityAliasRepository } from './entity-alias-repo.js';
import {
  seedChangeset,
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const AT = '2026-06-01T10:00:00.000Z';
const LATER = '2026-06-02T10:00:00.000Z';
const NO_TX = { __brand: 'Tx' } as unknown as Tx;

type Entity = { readonly key: string; readonly alias: string };

async function seedEntity(
  tx: Tx,
  workspaceId: string,
  name: string,
  withEvidence: boolean,
): Promise<Entity> {
  const unit = await seedUnit(tx, workspaceId, { key: `entities/${name}`, flavour: 'concept' });
  if (withEvidence) {
    const changeset = await seedChangeset(tx);
    const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: changeset.id });
    const source = await seedSource(tx, workspaceId);
    await seedEvidence(tx, revisionId, source.id);
  }
  const ledgerId = randomUUID();
  await sql`
    INSERT INTO brain.entity_merge_ledger (id, action, canonical_key, alias_norms, merged_evidence_snapshot, reason)
    VALUES (${ledgerId}::uuid, 'merged', ${unit.key}, ARRAY[${name}]::text[],
            '{"priorEntities":[],"evidence":[]}'::jsonb, 'seed')
  `.execute(txOf(tx));
  await sql`
    INSERT INTO brain.entity_alias (alias_norm, canonical_key, blocking_prefix, merge_ledger_id)
    VALUES (${name}, ${unit.key}, ${name.slice(0, 4)}, ${ledgerId}::uuid)
  `.execute(txOf(tx));
  return { key: unit.key, alias: name };
}

async function aliasRows(
  tx: Tx,
  aliases: readonly string[],
): Promise<readonly { alias_norm: string; canonical_key: string }[]> {
  const result = await sql<{ alias_norm: string; canonical_key: string }>`
    SELECT alias_norm, canonical_key FROM brain.entity_alias
    WHERE alias_norm = ANY (${[...aliases]}::text[]) ORDER BY alias_norm
  `.execute(txOf(tx));
  return result.rows;
}

describe('PgEntityAliasRepository argument checks', () => {
  const aliases = new PgEntityAliasRepository();

  it('refuses a candidate list without a workspace', async () => {
    const result = await aliases.candidates(NO_TX, '', 10);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a merge whose aliases lack a prior entity', async () => {
    const result = await aliases.applyMerge(NO_TX, {
      canonicalEntityId: 'entities/a',
      aliasIds: ['alpha'],
      ledgerId: randomUUID(),
      priorEntities: [],
      evidenceSnapshot: [],
      at: AT,
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgEntityAliasRepository', () => {
  const aliases = new PgEntityAliasRepository();

  it('lists aliases with the live evidence count of their entity', async () => {
    const found = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'aliases');
      await seedEntity(tx, workspaceId, 'zeta-service', true);
      await seedEntity(tx, workspaceId, 'zeta-svc', false);
      await setLocalRole(tx, 'review');
      const result = await aliases.candidates(tx, workspaceId, 1000);
      return result.ok ? result.value.filter((row) => row.alias.startsWith('zeta')) : [];
    });
    expect(found).toEqual([
      {
        aliasId: 'zeta-service',
        entityId: 'entities/zeta-service',
        alias: 'zeta-service',
        evidenceCount: 1,
      },
      { aliasId: 'zeta-svc', entityId: 'entities/zeta-svc', alias: 'zeta-svc', evidenceCount: 0 },
    ]);
  });

  it('restores alias rows and evidence links exactly after a merge and an unmerge', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'aliases');
      const keep = await seedEntity(tx, workspaceId, 'orbit-planner', true);
      const fold = await seedEntity(tx, workspaceId, 'orbit-plan', true);
      await setLocalRole(tx, 'review');
      const names = [keep.alias, fold.alias];
      const beforeRows = await aliasRows(tx, names);
      const links = await aliases.evidenceLinks(tx, names);
      if (!links.ok) {
        throw new Error('evidence links failed');
      }
      const ledgerId = randomUUID();
      const merged = await aliases.applyMerge(tx, {
        canonicalEntityId: keep.key,
        aliasIds: names,
        ledgerId,
        priorEntities: [
          { aliasId: keep.alias, entityId: keep.key },
          { aliasId: fold.alias, entityId: fold.key },
        ],
        evidenceSnapshot: links.value,
        at: AT,
      });
      const mergedRows = await aliasRows(tx, names);
      const ledger = await aliases.ledger(tx, ledgerId);
      if (!ledger.ok || ledger.value === null) {
        throw new Error('ledger row missing');
      }
      const restored = await aliases.restore(tx, ledger.value, LATER);
      const afterRows = await aliasRows(tx, names);
      const afterLinks = await aliases.evidenceLinks(tx, names);
      const reversed = await aliases.ledger(tx, ledgerId);
      const again = await aliases.restore(tx, ledger.value, LATER);
      const ledgerCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM brain.entity_merge_ledger
        WHERE canonical_key = ${keep.key} AND action IN ('merged', 'unmerged')
          AND (id = ${ledgerId}::uuid OR reverses_ledger_id = ${ledgerId}::uuid)
      `.execute(txOf(tx));
      return {
        merged,
        restored,
        beforeRows,
        mergedRows,
        afterRows,
        links: links.value,
        afterLinks,
        ledger: ledger.value,
        reversed,
        again,
        ledgerCount: ledgerCount.rows[0]?.count,
        keep,
      };
    });
    expect(outcome.merged.ok && outcome.restored.ok).toBe(true);
    expect(outcome.mergedRows.every((row) => row.canonical_key === outcome.keep.key)).toBe(true);
    expect(outcome.afterRows).toEqual(outcome.beforeRows);
    expect(outcome.afterLinks.ok && outcome.afterLinks.value).toEqual(outcome.links);
    expect(outcome.ledger.priorEntities).toHaveLength(2);
    expect(outcome.reversed.ok && outcome.reversed.value?.reversedAt).toBe(LATER);
    expect(outcome.ledgerCount).toBe(2);
    expect(!outcome.again.ok && outcome.again.error.details?.['reason']).toBe('merge_reversed');
  });

  it('gives the ledger no update or delete path', async () => {
    const codes = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'aliases');
      const entity = await seedEntity(tx, workspaceId, 'ledger-guard', false);
      await setLocalRole(tx, 'review');
      const codesOf: string[] = [];
      for (const statement of [
        sql`UPDATE brain.entity_merge_ledger SET reason = 'edited' WHERE canonical_key = ${entity.key}`,
        sql`DELETE FROM brain.entity_merge_ledger WHERE canonical_key = ${entity.key}`,
      ]) {
        await sql`SAVEPOINT guard`.execute(txOf(tx));
        try {
          await statement.execute(txOf(tx));
          codesOf.push('allowed');
        } catch (error) {
          codesOf.push((error as { code?: string }).code ?? 'unknown');
        }
        await sql`ROLLBACK TO SAVEPOINT guard`.execute(txOf(tx));
      }
      return codesOf;
    });
    expect(codes).toEqual(['42501', '42501']);
  });

  it('refuses a restore after an alias moved to another merge', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'aliases');
      const first = await seedEntity(tx, workspaceId, 'comet-core', false);
      const second = await seedEntity(tx, workspaceId, 'comet-kernel', false);
      await setLocalRole(tx, 'review');
      const names = [first.alias, second.alias];
      const priorEntities = [
        { aliasId: first.alias, entityId: first.key },
        { aliasId: second.alias, entityId: second.key },
      ];
      const firstLedger = randomUUID();
      await aliases.applyMerge(tx, {
        canonicalEntityId: first.key,
        aliasIds: names,
        ledgerId: firstLedger,
        priorEntities,
        evidenceSnapshot: [],
        at: AT,
      });
      await aliases.applyMerge(tx, {
        canonicalEntityId: second.key,
        aliasIds: names,
        ledgerId: randomUUID(),
        priorEntities,
        evidenceSnapshot: [],
        at: AT,
      });
      const ledger = await aliases.ledger(tx, firstLedger);
      if (!ledger.ok || ledger.value === null) {
        throw new Error('ledger row missing');
      }
      return aliases.restore(tx, ledger.value, LATER);
    });
    expect(!outcome.ok && outcome.error.details?.['reason']).toBe('alias_changed');
  });

  it('reports an unknown ledger id as absent', async () => {
    const found = await rolledBackAs('review', async (tx) => aliases.ledger(tx, randomUUID()));
    expect(found.ok && found.value).toBeNull();
  });
});
