// SPDX-License-Identifier: Apache-2.0
import type { ContestObservation } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { PgContestsRepository } from './contests-repo.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { seedChangeset, seedUnit, seedWorkspace } from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';

const AT = '2026-06-01T10:00:00.000Z';

let counter = 0;

function nextId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0xc0e000 + counter).toString(16).padStart(12, '0')}`;
}

function observationOf(overrides: Partial<ContestObservation> = {}): ContestObservation {
  return {
    originKey: 'doc:handbook',
    observedDay: '2026-06-01',
    baseSha: null,
    synthetic: false,
    proposalId: nextId(),
    assertionHash: `sha256:${'1'.repeat(64)}`,
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgContestsRepository', () => {
  const contests = new PgContestsRepository();

  it('opens one pending row for a unit and appends a new sighting of the same assertion', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      await setLocalRole(tx, 'review');
      const first = observationOf();
      const challenger = first.proposalId;
      const created = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: challenger,
        observation: first,
      });
      const second = observationOf({ originKey: 'doc:other', assertionHash: first.assertionHash });
      const merged = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: challenger,
        observation: second,
      });
      return { created, merged };
    });
    expect(seen.created.ok && 'row' in seen.created.value && seen.created.value.row.status).toBe(
      'pending',
    );
    expect(seen.created.ok && 'row' in seen.created.value && seen.created.value.merged).toBe(false);
    expect(seen.merged.ok && 'row' in seen.merged.value && seen.merged.value.merged).toBe(true);
    expect(
      seen.merged.ok && 'row' in seen.merged.value && seen.merged.value.row.observations,
    ).toHaveLength(2);
  });

  it('records no new observation when the same origin, day and base commit are observed again', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      await setLocalRole(tx, 'review');
      const first = observationOf({ baseSha: 'a'.repeat(40) });
      const input = { unitId: unit.id, challengerProposalId: first.proposalId, observation: first };
      await contests.recordObservation(tx, input);
      const repeated = await contests.recordObservation(tx, {
        ...input,
        observation: { ...first, proposalId: nextId() },
      });
      return repeated;
    });
    expect(seen.ok && 'row' in seen.value && seen.value.merged).toBe(true);
    expect(seen.ok && 'row' in seen.value && seen.value.row.observations).toHaveLength(1);
  });

  it('reports the open row and writes nothing when another assertion contests the same unit', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      await setLocalRole(tx, 'review');
      const first = observationOf();
      const created = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: first.proposalId,
        observation: first,
      });
      const rival = observationOf({ assertionHash: `sha256:${'2'.repeat(64)}` });
      const conflict = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: rival.proposalId,
        observation: rival,
      });
      const rows = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM work.pending_contest WHERE unit_id = ${unit.id}::uuid
      `.execute(txOf(tx));
      return { created, conflict, rows: rows.rows[0]?.count };
    });
    const rowId =
      seen.created.ok && 'row' in seen.created.value ? seen.created.value.row.id : 'missing';
    expect(seen.conflict.ok && seen.conflict.value).toEqual({
      conflict: 'contest_already_open',
      rowId,
    });
    expect(seen.rows).toBe(1);
  });

  it('moves a row through pending, open and resolved and refuses a stale transition', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      await setLocalRole(tx, 'review');
      const observation = observationOf();
      const created = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: observation.proposalId,
        observation,
      });
      const id = created.ok && 'row' in created.value ? created.value.row.id : 'missing';
      const notOpenYet = await contests.lockForResolve(tx, id);
      const opened = await contests.setStatus(tx, id, 'open', AT);
      const reopened = await contests.setStatus(tx, id, 'open', AT);
      const locked = await contests.lockForResolve(tx, id);
      const resolved = await contests.setStatus(tx, id, 'resolved', AT);
      const rejectResolved = await contests.setStatus(tx, id, 'rejected', AT);
      const row = await contests.get(tx, id);
      return { notOpenYet, opened, reopened, locked, resolved, rejectResolved, row, observation };
    });
    expect(seen.notOpenYet.ok && seen.notOpenYet.value).toBeNull();
    expect(seen.opened.ok).toBe(true);
    expect(!seen.reopened.ok && seen.reopened.error.code).toBe('conflict');
    expect(seen.locked.ok && seen.locked.value?.challengerProposalIds).toEqual([
      seen.observation.proposalId,
    ]);
    expect(seen.resolved.ok).toBe(true);
    expect(!seen.rejectResolved.ok && seen.rejectResolved.error.code).toBe('conflict');
    expect(seen.row.ok && seen.row.value?.status).toBe('resolved');
    expect(seen.row.ok && seen.row.value?.openedAt).not.toBeNull();
  });

  it('records the resolution changeset and finds the open rows it resolves', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      const changeset = await seedChangeset(tx, { status: 'staged' });
      await setLocalRole(tx, 'review');
      const observation = observationOf();
      const created = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: observation.proposalId,
        observation,
      });
      const id = created.ok && 'row' in created.value ? created.value.row.id : 'missing';
      await contests.setStatus(tx, id, 'open', AT);
      const resolution = await contests.setResolution(tx, id, changeset.id);
      return {
        resolution,
        found: await contests.resolvedBy(tx, changeset.id),
        none: await contests.resolvedBy(tx, nextId()),
        id,
        unitId: unit.id,
      };
    });
    expect(seen.resolution.ok).toBe(true);
    expect(seen.found.ok && seen.found.value).toEqual([{ id: seen.id, unitId: seen.unitId }]);
    expect(seen.none.ok && seen.none.value).toEqual([]);
  });

  it('lists pending rows by their last re-check and drops a row once it is rechecked', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'contests'));
      await setLocalRole(tx, 'review');
      const observation = observationOf();
      const created = await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: observation.proposalId,
        observation,
      });
      const id = created.ok && 'row' in created.value ? created.value.row.id : 'missing';
      const future = '2999-01-01T00:00:00.000Z';
      const stale = await contests.listStalePending(tx, future, 1000);
      await contests.markRechecked(tx, id, '2999-06-01T00:00:00.000Z');
      const afterRecheck = await contests.listStalePending(tx, future, 1000);
      return { stale, afterRecheck, id };
    });
    expect(seen.stale.ok && seen.stale.value.map((row) => row.id)).toContain(seen.id);
    expect(seen.afterRecheck.ok && seen.afterRecheck.value.map((row) => row.id)).not.toContain(
      seen.id,
    );
  });

  it('lists contest proposals that no observation names yet', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'contests');
      const unit = await seedUnit(tx, workspaceId);
      const insert = async (named: boolean): Promise<string> => {
        const result = await sql<{ id: string }>`
          INSERT INTO work.proposal (workspace_id, kind, target_ref, payload, rationale, evidence, produced_by, op, payload_hash)
          VALUES (
            ${workspaceId}::uuid, 'ku_update', 'unit/key',
            ${JSON.stringify({ contest: { incumbentUnitId: unit.id, originKey: 'doc:handbook', observedDay: '2026-06-01', assertionHash: `sha256:${'3'.repeat(64)}`, baseSha: null, synthetic: named } })}::jsonb,
            'why', '[]'::jsonb, 'tester', 'CONTEST', ${`sha256:${'4'.repeat(64)}`}
          )
          RETURNING id
        `.execute(txOf(tx));
        return result.rows[0]?.id ?? '';
      };
      const owed = await insert(false);
      const named = await insert(true);
      await setLocalRole(tx, 'review');
      await contests.recordObservation(tx, {
        unitId: unit.id,
        challengerProposalId: named,
        observation: observationOf({ proposalId: named }),
      });
      return { owed, named, listed: await contests.listOwed(tx, 1000) };
    });
    const proposalIds = seen.listed.ok ? seen.listed.value.map((item) => item.proposalId) : [];
    expect(proposalIds).toContain(seen.owed);
    expect(proposalIds).not.toContain(seen.named);
  });
});

describe.skipIf(!databaseTestsConfigured())(
  'PgContestsRepository concurrent first observations',
  () => {
    const contests = new PgContestsRepository();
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

    it('leaves exactly one row when two transactions record the first observation of a unit together', async () => {
      const setup = connect();
      const seeded = await new PgUnitOfWork(setup.db).run(async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'contests-race');
        return { workspaceId, unit: await seedUnit(tx, workspaceId) };
      });
      try {
        const hash = `sha256:${'5'.repeat(64)}`;
        const record = (originKey: string): Promise<unknown> => {
          const observation = observationOf({ originKey, assertionHash: hash });
          return new PgUnitOfWork(connect().db).run(async (tx) => {
            await setLocalRole(tx, 'review');
            return contests.recordObservation(tx, {
              unitId: seeded.unit.id,
              challengerProposalId: observation.proposalId,
              observation,
            });
          });
        };
        const outcomes = await Promise.all([record('doc:a'), record('doc:b')]);
        expect(outcomes.every((outcome) => (outcome as { ok: boolean }).ok)).toBe(true);
        const stored = await setup.db.transaction().execute(async (trx) =>
          sql<{ count: number; observations: number }>`
          SELECT count(*)::int AS count, max(jsonb_array_length(observations))::int AS observations
          FROM work.pending_contest WHERE unit_id = ${seeded.unit.id}::uuid
        `.execute(trx),
        );
        expect(stored.rows[0]).toEqual({ count: 1, observations: 2 });
      } finally {
        await setup.db.transaction().execute(async (trx) => {
          await sql`DELETE FROM work.pending_contest WHERE unit_id = ${seeded.unit.id}::uuid`.execute(
            trx,
          );
          await sql`DELETE FROM brain.knowledge_unit WHERE workspace_id = ${seeded.workspaceId}::uuid`.execute(
            trx,
          );
          await sql`DELETE FROM brain.workspace WHERE id = ${seeded.workspaceId}::uuid`.execute(
            trx,
          );
        });
      }
    });
  },
);
