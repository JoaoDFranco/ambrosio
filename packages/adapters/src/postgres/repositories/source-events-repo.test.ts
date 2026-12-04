// SPDX-License-Identifier: Apache-2.0
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import {
  PgEvidenceRepository,
  PgPrivacyPurgePort,
  PgSourceEventRepository,
} from './source-events-repo.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import {
  HeldRollback,
  createGate,
  seedEvidence,
  seedRelation,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
  settlesWithin,
} from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';

const AT = '2026-06-01T10:00:00.000Z';

function eventOf(
  sourceId: string,
  overrides: Partial<Parameters<PgSourceEventRepository['append']>[1]> = {},
): Parameters<PgSourceEventRepository['append']>[1] {
  return {
    sourceId,
    sourceKey: `source-key-${sourceId}`,
    kind: 'reclassified',
    actor: 'owner',
    newClassification: 'confidential',
    reason: 'owner decision',
    at: AT,
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgSourceEventRepository', () => {
  const events = new PgSourceEventRepository();

  it('reports the source classification until a later event changes it', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'events');
      const source = await seedSource(tx, workspaceId, 'internal');
      await setLocalRole(tx, 'review');
      const before = await events.currentClassification(tx, source.id);
      await events.append(tx, eventOf(source.id, { newClassification: 'confidential' }));
      const narrowed = await events.currentClassification(tx, source.id);
      await events.append(
        tx,
        eventOf(source.id, {
          kind: 'access_narrowed',
          newClassification: 'restricted',
          at: '2026-06-02T10:00:00.000Z',
        }),
      );
      const restricted = await events.currentClassification(tx, source.id);
      return { before, narrowed, restricted };
    });
    expect(seen.before.ok && seen.before.value).toBe('internal');
    expect(seen.narrowed.ok && seen.narrowed.value).toBe('confidential');
    expect(seen.restricted.ok && seen.restricted.value).toBe('restricted');
  });

  it('answers whether a purge or another kind of event was recorded', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'events');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'review');
      const key = `key-${source.id}`;
      const none = await events.hasPurgedFor(tx, source.id);
      await events.append(
        tx,
        eventOf(source.id, { sourceKey: key, kind: 'deleted', newClassification: null }),
      );
      const afterDelete = await events.hasKind(tx, key, 'deleted');
      const stillNotPurged = await events.hasPurgedFor(tx, source.id);
      await events.append(
        tx,
        eventOf(source.id, { sourceKey: key, kind: 'purged', newClassification: null }),
      );
      const purged = await events.hasPurgedFor(tx, source.id);
      return { none, afterDelete, stillNotPurged, purged };
    });
    expect(seen.none.ok && seen.none.value).toBe(false);
    expect(seen.afterDelete.ok && seen.afterDelete.value).toBe(true);
    expect(seen.stillNotPurged.ok && seen.stillNotPurged.value).toBe(false);
    expect(seen.purged.ok && seen.purged.value).toBe(true);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgSourceEventRepository concurrent readers', () => {
  const events = new PgSourceEventRepository();
  const handles: ReturnType<typeof createDatabase>[] = [];

  function connect(): ReturnType<typeof createDatabase> {
    const url = ownerTestDatabaseUrl();
    if (url === undefined) {
      throw new Error('owner database url is not configured');
    }
    const handle = createDatabase({ connectionString: url });
    handles.push(handle);
    return handle;
  }

  afterAll(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
  });

  it('shows the old classification to a concurrent reader until the reclassification commits', async () => {
    const setup = connect();
    const setupUow = new PgUnitOfWork(setup.db);
    const seeded = await setupUow.run(async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'events-race');
      return { workspaceId, source: await seedSource(tx, workspaceId, 'internal') };
    });
    try {
      const appended = createGate();
      const release = createGate();
      const writer = new PgUnitOfWork(connect().db).run(async (tx) => {
        await setLocalRole(tx, 'review');
        await events.append(tx, eventOf(seeded.source.id, { newClassification: 'restricted' }));
        appended.open();
        await release.passed;
      });
      await appended.passed;
      const during = await new PgUnitOfWork(connect().db)
        .run(async (tx) => {
          await setLocalRole(tx, 'review');
          throw new HeldRollback(await events.currentClassification(tx, seeded.source.id));
        })
        .catch((error: unknown) => {
          if (error instanceof HeldRollback) {
            return error.outcome as Awaited<
              ReturnType<PgSourceEventRepository['currentClassification']>
            >;
          }
          throw error;
        });
      expect(during.ok && during.value).toBe('internal');
      expect(await settlesWithin(writer, 200)).toBe(false);
      release.open();
      await writer;
      const after = await new PgUnitOfWork(connect().db).run(async (tx) => {
        await setLocalRole(tx, 'review');
        return events.currentClassification(tx, seeded.source.id);
      });
      expect(after.ok && after.value).toBe('restricted');
    } finally {
      await setup.db.transaction().execute(async (trx) => {
        await sql`DELETE FROM work.source_event WHERE source_id = ${seeded.source.id}::uuid`.execute(
          trx,
        );
        await sql`DELETE FROM work.source WHERE workspace_id = ${seeded.workspaceId}::uuid`.execute(
          trx,
        );
        await sql`DELETE FROM brain.workspace WHERE id = ${seeded.workspaceId}::uuid`.execute(trx);
      });
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('PgEvidenceRepository', () => {
  const evidence = new PgEvidenceRepository();
  const events = new PgSourceEventRepository();
  const purge = new PgPrivacyPurgePort();

  async function seedSupported(tx: Parameters<typeof seedWorkspace>[0]): Promise<{
    workspaceId: string;
    unitId: string;
    parentId: string;
    revisionId: string;
    sourceId: string;
  }> {
    const workspaceId = await seedWorkspace(tx, 'evidence');
    const unit = await seedUnit(tx, workspaceId);
    const parent = await seedUnit(tx, workspaceId);
    const revisionId = await seedRevision(tx, unit.id, 1, { origin: 'machine' });
    await seedRevision(tx, parent.id, 1);
    const source = await seedSource(tx, workspaceId, 'internal', { authorityClass: 'code' });
    await seedEvidence(tx, revisionId, source.id);
    await seedRelation(tx, { from: parent.id, to: unit.id, relation: 'depends_on' });
    return { workspaceId, unitId: unit.id, parentId: parent.id, revisionId, sourceId: source.id };
  }

  it('finds the units that depend on a source and the units reached through relations', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seeded = await seedSupported(tx);
      await setLocalRole(tx, 'review');
      return {
        seeded,
        dependents: await evidence.dependentsOf(tx, seeded.sourceId),
        live: await evidence.hasLiveEvidence(tx, seeded.sourceId),
        related: await evidence.relationDependentsOf(tx, [seeded.unitId]),
        inputs: await evidence.supportInputs(tx, seeded.unitId),
      };
    });
    expect(seen.dependents.ok && seen.dependents.value).toEqual([seen.seeded.unitId]);
    expect(seen.live.ok && seen.live.value).toBe(true);
    expect(seen.related.ok && seen.related.value).toContain(seen.seeded.parentId);
    expect(seen.inputs.ok && seen.inputs.value).toHaveLength(1);
  });

  it('withdraws the evidence of a source and then stops counting it as live support', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seeded = await seedSupported(tx);
      await setLocalRole(tx, 'review');
      const locked = await evidence.lockSourcesExclusive(tx, [seeded.sourceId]);
      const withdrawn = await evidence.withdrawForSource(tx, seeded.sourceId, AT);
      const again = await evidence.withdrawForSource(tx, seeded.sourceId, AT);
      return {
        seeded,
        locked,
        withdrawn,
        again,
        live: await evidence.hasLiveEvidence(tx, seeded.sourceId),
        inputs: await evidence.supportInputs(tx, seeded.unitId),
      };
    });
    expect(seen.locked.ok).toBe(true);
    expect(seen.withdrawn.ok && seen.withdrawn.value).toEqual([seen.seeded.unitId]);
    expect(seen.again.ok && seen.again.value).toEqual([]);
    expect(seen.live.ok && seen.live.value).toBe(false);
    expect(seen.inputs.ok && seen.inputs.value).toHaveLength(0);
  });

  it('deletes a source on the privacy pool while the evidence and the purge event stay', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seeded = await seedSupported(tx);
      await setLocalRole(tx, 'review');
      await evidence.withdrawForSource(tx, seeded.sourceId, AT);
      await events.append(
        tx,
        eventOf(seeded.sourceId, { kind: 'purged', newClassification: null }),
      );
      await sql`RESET ROLE`.execute(txOf(tx));
      await setLocalRole(tx, 'privacy');
      const deleted = await purge.deleteSource(tx, seeded.sourceId);
      await sql`RESET ROLE`.execute(txOf(tx));
      const evidenceRows = await sql<{ source_id: string | null; withdrawn: boolean }>`
        SELECT source_id, withdrawn_at IS NOT NULL AS withdrawn
        FROM brain.ku_evidence WHERE revision_id = ${seeded.revisionId}::uuid
      `.execute(txOf(tx));
      const eventRows = await sql<{ kind: string }>`
        SELECT kind FROM work.source_event WHERE source_key = ${`source-key-${seeded.sourceId}`}
      `.execute(txOf(tx));
      await setLocalRole(tx, 'review');
      const pending = await purge.listPending(tx, 10);
      return {
        seeded,
        deleted,
        evidenceRows: evidenceRows.rows,
        eventRows: eventRows.rows,
        pending,
      };
    });
    expect(seen.deleted.ok).toBe(true);
    expect(seen.evidenceRows).toEqual([{ source_id: null, withdrawn: true }]);
    expect(seen.eventRows.map((row) => row.kind)).toEqual(['purged']);
    expect(seen.pending.ok && seen.pending.value.map((row) => row.sourceId)).not.toContain(
      seen.seeded.sourceId,
    );
  });

  it('refuses to delete a source on the review pool', async () => {
    const result = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'evidence');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'review');
      return purge.deleteSource(tx, source.id);
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});
