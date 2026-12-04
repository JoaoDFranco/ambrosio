// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { UseLedgerRowV2 } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { PgUseLedgerRepository, PgVerifiedStampWriter } from './use-ledger-repo.js';
import {
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const AT = '2026-06-01T10:00:00.000Z';
const SHA = 'a'.repeat(40);

let counter = 0;

function nextId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0x1ed000 + counter).toString(16).padStart(12, '0')}`;
}

function rowOf(unitId: string, overrides: Partial<UseLedgerRowV2> = {}): UseLedgerRowV2 {
  return {
    unitId,
    workItemId: nextId(),
    runId: nextId(),
    sha: SHA,
    passed: true,
    checkKind: 'test',
    recordedAt: AT,
    ...overrides,
  };
}

describe('PgUseLedgerRepository argument checks', () => {
  it('refuses a ledger row whose ids are not UUIDs', async () => {
    const result = await new PgUseLedgerRepository().insertIfAbsent(NO_TX, rowOf('not-a-uuid'));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgUseLedgerRepository', () => {
  const ledger = new PgUseLedgerRepository();

  it('ignores a second row for the same unit and run and counts passes since a time', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'ledger'));
      const first = rowOf(unit.id);
      const inserted = await ledger.insertIfAbsent(tx, first);
      const duplicate = await ledger.insertIfAbsent(tx, { ...first, workItemId: nextId() });
      await ledger.insertIfAbsent(tx, rowOf(unit.id, { passed: false }));
      await ledger.insertIfAbsent(tx, rowOf(unit.id, { recordedAt: '2026-05-01T00:00:00.000Z' }));
      return {
        inserted,
        duplicate,
        recent: await ledger.passesWithin(tx, unit.id, '2026-05-15T00:00:00.000Z'),
        all: await ledger.passesWithin(tx, unit.id, '2026-01-01T00:00:00.000Z'),
      };
    });
    expect(seen.inserted.ok && seen.inserted.value.inserted).toBe(true);
    expect(seen.duplicate.ok && seen.duplicate.value.inserted).toBe(false);
    expect(seen.recent.ok && seen.recent.value).toBe(1);
    expect(seen.all.ok && seen.all.value).toBe(2);
  });

  it('leaves the verification stamp and the evidence unchanged after one hundred recorded uses', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ledger');
      const unit = await seedUnit(tx, workspaceId);
      const revisionId = await seedRevision(tx, unit.id, 1);
      const source = await seedSource(tx, workspaceId);
      await seedEvidence(tx, revisionId, source.id);
      for (let index = 0; index < 100; index += 1) {
        await ledger.insertIfAbsent(tx, rowOf(unit.id));
      }
      const state = await sql<{ verified: string | null; evidence: number; ledger: number }>`
        SELECT u.last_verified_at::text AS verified,
               (SELECT count(*)::int FROM brain.ku_evidence WHERE revision_id = ${revisionId}::uuid) AS evidence,
               (SELECT count(*)::int FROM work.use_ledger WHERE unit_id = u.id) AS ledger
        FROM brain.knowledge_unit u WHERE u.id = ${unit.id}::uuid
      `.execute(txOf(tx));
      return state.rows[0];
    });
    expect(seen).toEqual({ verified: null, evidence: 1, ledger: 100 });
  });
});

describe.skipIf(!databaseTestsConfigured())('PgVerifiedStampWriter', () => {
  const ledger = new PgUseLedgerRepository();
  const writer = new PgVerifiedStampWriter();

  async function stampOf(tx: Tx, unitId: string): Promise<string | null> {
    const result = await sql<{ at: string | null }>`
      SELECT last_verified_at::text AS at FROM brain.knowledge_unit WHERE id = ${unitId}::uuid
    `.execute(txOf(tx));
    return result.rows[0]?.at ?? null;
  }

  it('stamps the unit once a passed independent check of the run is on the ledger', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'ledger'));
      const row = rowOf(unit.id, { checkKind: 'ci' });
      await ledger.insertIfAbsent(tx, row);
      await setLocalRole(tx, 'meta');
      const stamped = await writer.stampLastVerified(tx, unit.id, AT, {
        runId: row.runId,
        checkKind: 'ci',
      });
      const older = await writer.stampLastVerified(tx, unit.id, '2026-01-01T00:00:00.000Z', {
        runId: row.runId,
        checkKind: 'ci',
      });
      return { stamped, older, stamp: await stampOf(tx, unit.id) };
    });
    expect(seen.stamped.ok && seen.older.ok).toBe(true);
    expect(new Date(seen.stamp ?? '').toISOString()).toBe(AT);
  });

  it('refuses the stamp when no passed independent check of that run exists', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'ledger'));
      const failed = rowOf(unit.id, { passed: false });
      await ledger.insertIfAbsent(tx, failed);
      const passed = rowOf(unit.id, { checkKind: 'test' });
      await ledger.insertIfAbsent(tx, passed);
      await setLocalRole(tx, 'meta');
      return {
        none: await writer.stampLastVerified(tx, unit.id, AT, {
          runId: nextId(),
          checkKind: 'test',
        }),
        failed: await writer.stampLastVerified(tx, unit.id, AT, {
          runId: failed.runId,
          checkKind: 'test',
        }),
        otherKind: await writer.stampLastVerified(tx, unit.id, AT, {
          runId: passed.runId,
          checkKind: 'execution',
        }),
        unknownUnit: await writer.stampLastVerified(tx, nextId(), AT, {
          runId: passed.runId,
          checkKind: 'test',
        }),
        stamp: await stampOf(tx, unit.id),
      };
    });
    expect(!seen.none.ok && seen.none.error.code).toBe('precondition_failed');
    expect(!seen.failed.ok && seen.failed.error.code).toBe('precondition_failed');
    expect(!seen.otherKind.ok && seen.otherKind.error.code).toBe('precondition_failed');
    expect(!seen.unknownUnit.ok && seen.unknownUnit.error.code).toBe('not_found');
    expect(seen.stamp).toBeNull();
  });

  it('keeps the read pool from writing the stamp directly', async () => {
    const code = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'ledger'));
      await setLocalRole(tx, 'read');
      try {
        await sql`UPDATE brain.knowledge_unit SET last_verified_at = now() WHERE id = ${unit.id}::uuid`.execute(
          txOf(tx),
        );
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? null;
      }
    });
    expect(code).toBe('42501');
  });
});
