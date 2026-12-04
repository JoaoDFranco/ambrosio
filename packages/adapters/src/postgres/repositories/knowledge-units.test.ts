// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredEvidence, StoredRevision, UnitIdentity } from '@ambrosio/app-knowledge';
import type { KnowledgeUnit } from '@ambrosio/domain-knowledge';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { MAX_RELATION_HOPS, PgUnitRepository, PgUnitStatePort } from './knowledge-units.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import {
  HeldRollback,
  createGate,
  purgeWorkspace,
  resetRole,
  settlesWithin,
  seedChangeset,
  seedEvidence,
  seedRelation,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';
import { RepositoryFailure } from './repository-support.js';

const NO_TX: Tx = { __brain: 'unused' } as unknown as Tx;
const AS_OF = '2026-06-01T00:00:00.000Z';
const CREATED = '2026-05-01T00:00:00.000Z';
const WORKSPACE = '00000000-0000-4000-8000-00000000d0a1';
const IDENTITY: UnitIdentity = {
  classification: 'internal',
  flavour: 'fact',
  brainScope: 'personal',
  liftTier: 'T2',
  t3Meta: null,
  locked: false,
  orgRole: null,
};

let counter = 0;

function idOf(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
}

function unitOf(
  workspaceId: string,
  key: string,
  overrides: Partial<KnowledgeUnit> = {},
): KnowledgeUnit {
  return {
    id: idOf(),
    workspaceId,
    key,
    flavour: 'fact',
    status: 'proposed',
    currentRevisionId: null,
    dok: null,
    confidence: 'inferred',
    humanConfirmed: false,
    classification: 'internal',
    halfLife: 'medium',
    scope: { domains: [], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...overrides,
  };
}

function revisionOf(
  unitId: string,
  rev: number,
  overrides: Partial<StoredRevision> = {},
): StoredRevision {
  return {
    id: idOf(),
    unitId,
    rev,
    schemaId: 'ambrosio.ku/fact@1',
    body: { claim: `claim ${String(rev)}` },
    statement: `statement ${String(rev)}`,
    humanStatement: null,
    machineStatement: null,
    origin: 'human',
    actor: 'user-1',
    runId: null,
    blueprintVersion: null,
    model: null,
    changeKind: rev === 1 ? 'create' : 'edit',
    changeReason: 'seeded revision',
    parentRevId: null,
    reviewStatus: 'accepted',
    reviewedBy: null,
    reviewedAt: null,
    createdAt: CREATED,
    changesetId: null,
    restoresChangesetId: null,
    unitStatus: 'accepted',
    supersededBy: null,
    humanConfirmed: false,
    validFrom: null,
    validTo: null,
    validFromPrecision: null,
    validToPrecision: null,
    ...overrides,
  };
}

function evidenceOf(
  revisionId: string,
  sourceId: string,
  overrides: Partial<StoredEvidence> = {},
): StoredEvidence {
  return {
    id: idOf(),
    revisionId,
    sourceId,
    locator: { section: 'intro' },
    quote: null,
    stance: 'supports',
    sourceKey: 'seed-source-key',
    supportLabel: null,
    withdrawnAt: null,
    ...overrides,
  };
}

async function failureCodeOf(action: Promise<unknown>): Promise<string | null> {
  try {
    await action;
    return null;
  } catch (error) {
    return error instanceof RepositoryFailure ? error.failure.code : 'unexpected';
  }
}

describe('PgUnitRepository argument checks', () => {
  const repository = new PgUnitRepository();

  it('rejects an empty or malformed workspace id on every read', async () => {
    for (const workspaceId of ['', '  ', 'not-a-uuid']) {
      const outcomes = [
        await repository.search(NO_TX, workspaceId, {}),
        await repository.getByKey(NO_TX, workspaceId, 'a/b'),
        await repository.getById(NO_TX, workspaceId, WORKSPACE),
        await repository.listRevisions(NO_TX, workspaceId, WORKSPACE),
        await repository.getRevisionById(NO_TX, workspaceId, WORKSPACE),
        await repository.getRevisionByRef(NO_TX, workspaceId, 'a/b@r1'),
        await repository.listEvidenceForRevision(NO_TX, workspaceId, WORKSPACE),
        await repository.expandRelations(NO_TX, workspaceId, [WORKSPACE], 1, AS_OF),
      ];
      for (const outcome of outcomes) {
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error.code).toBe('validation_failed');
        }
      }
    }
  });

  it('treats an id that is not a UUID as unknown instead of querying', async () => {
    const byId = await repository.getById(NO_TX, WORKSPACE, 'nope');
    const revisions = await repository.listRevisions(NO_TX, WORKSPACE, 'nope');
    const revision = await repository.getRevisionById(NO_TX, WORKSPACE, 'nope');
    const evidence = await repository.listEvidenceForRevision(NO_TX, WORKSPACE, 'nope');
    const highest = await repository.maxRev(NO_TX, 'nope');
    expect(byId.ok && byId.value).toBeNull();
    expect(revisions.ok && revisions.value).toEqual([]);
    expect(revision.ok && revision.value).toBeNull();
    expect(evidence.ok && evidence.value).toEqual([]);
    expect(highest.ok && highest.value).toBe(0);
  });

  it('rejects a revision reference that is not a key with a revision number', async () => {
    for (const ref of ['billing/refunds', 'billing/refunds@2', 'billing/refunds@r0', '@r1']) {
      const outcome = await repository.getRevisionByRef(NO_TX, WORKSPACE, ref);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
  });

  it('rejects a relation expansion deeper than two hops or shorter than one', async () => {
    expect(MAX_RELATION_HOPS).toBe(2);
    for (const maxHops of [0, 3, 1.5]) {
      const outcome = await repository.expandRelations(
        NO_TX,
        WORKSPACE,
        [WORKSPACE],
        maxHops,
        AS_OF,
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
  });

  it('expands nothing from seeds that are not unit ids', async () => {
    const outcome = await repository.expandRelations(NO_TX, WORKSPACE, ['x', ''], 2, AS_OF);
    expect(outcome.ok && outcome.value).toEqual([]);
  });

  it('rejects a cursor that this list did not issue', async () => {
    const outcome = await repository.search(NO_TX, WORKSPACE, { cursor: '!!not-a-cursor!!' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('refuses a revision that is not accepted before touching the database', async () => {
    const code = await failureCodeOf(
      repository.insertRevision(NO_TX, revisionOf(WORKSPACE, 1, { reviewStatus: 'proposed' })),
    );
    expect(code).toBe('validation_failed');
  });

  it('refuses a machine or mixed revision without a recorded human reviewer', async () => {
    for (const origin of ['machine', 'mixed'] as const) {
      const code = await failureCodeOf(
        repository.insertRevision(NO_TX, revisionOf(WORKSPACE, 1, { origin })),
      );
      expect(code).toBe('invariant_violated');
    }
  });

  it('refuses a revision whose run id is not a UUID', async () => {
    const code = await failureCodeOf(
      repository.insertRevision(NO_TX, revisionOf(WORKSPACE, 1, { runId: 'run-17' })),
    );
    expect(code).toBe('validation_failed');
  });

  it('refuses a machine revision whose reviewer is not a human', async () => {
    for (const reviewedBy of ['run:review', 'job:nightly', '', 'agent:bot']) {
      const code = await failureCodeOf(
        repository.insertRevision(
          NO_TX,
          revisionOf(WORKSPACE, 1, { origin: 'machine', reviewedBy, reviewedAt: CREATED }),
        ),
      );
      expect(code).toBe('invariant_violated');
    }
  });

  it('refuses a unit with an unsupported lift tier or organisation role', async () => {
    const unit = unitOf(WORKSPACE, 'a/b');
    expect(
      await failureCodeOf(repository.insertUnit(NO_TX, unit, { ...IDENTITY, liftTier: 'T9' })),
    ).toBe('validation_failed');
    expect(
      await failureCodeOf(repository.insertUnit(NO_TX, unit, { ...IDENTITY, orgRole: 'boss' })),
    ).toBe('validation_failed');
  });
});

describe('PgUnitStatePort argument checks', () => {
  const port = new PgUnitStatePort();

  it('does nothing for an empty list of units or ids that are not UUIDs', async () => {
    for (const ids of [[], ['nope']]) {
      const locked = await port.lockUnits(NO_TX, ids);
      const disputed = await port.markDisputed(NO_TX, ids);
      const stale = await port.markStale(NO_TX, ids);
      const cleared = await port.clearDisputed(NO_TX, ids);
      const tightened = await port.tighten(NO_TX, ids);
      expect([locked.ok, disputed.ok, stale.ok, cleared.ok]).toEqual([true, true, true, true]);
      expect(tightened.ok && tightened.value).toEqual([]);
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('PgUnitRepository', () => {
  const repository = new PgUnitRepository();

  it('stores a unit as proposed and serves it as accepted once its first revision is stored', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      const before = await repository.getByKey(tx, workspaceId, unit.key);
      const revision = revisionOf(unit.id, 1);
      await repository.insertRevision(tx, revision);
      const after = await repository.getById(tx, workspaceId, unit.id);
      return { before, after, revisionId: revision.id };
    });
    expect(seen.before.ok && seen.before.value?.status).toBe('proposed');
    expect(seen.before.ok && seen.before.value?.currentRevisionId).toBeNull();
    expect(seen.after.ok && seen.after.value?.status).toBe('accepted');
    expect(seen.after.ok && seen.after.value?.currentRevisionId).toBe(seen.revisionId);
  });

  it('resolves a key with a revision number after three revisions', async () => {
    const resolved = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      for (const rev of [1, 2, 3]) {
        await repository.insertRevision(tx, revisionOf(unit.id, rev));
      }
      await setLocalRole(tx, 'read');
      return {
        second: await repository.getRevisionByRef(tx, workspaceId, 'billing/refund-window@r2'),
        missing: await repository.getRevisionByRef(tx, workspaceId, 'billing/refund-window@r9'),
        unknownKey: await repository.getRevisionByRef(tx, workspaceId, 'billing/unknown@r1'),
      };
    });
    expect(resolved.second.ok && resolved.second.value?.rev).toBe(2);
    expect(resolved.second.ok && resolved.second.value?.statement).toBe('statement 2');
    expect(resolved.missing.ok && resolved.missing.value).toBeNull();
    expect(resolved.unknownKey.ok && resolved.unknownKey.value).toBeNull();
  });

  it('never mixes the units of two workspaces that use the same key', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const first = await seedWorkspace(tx, 'units');
      const second = await seedWorkspace(tx, 'units');
      const firstUnit = await seedUnit(tx, first, { key: 'billing/refund-window' });
      const secondUnit = await seedUnit(tx, second, { key: 'billing/refund-window' });
      await seedRevision(tx, firstUnit.id, 1, { statement: 'first workspace statement' });
      await seedRevision(tx, secondUnit.id, 1, { statement: 'second workspace statement' });
      await setLocalRole(tx, 'read');
      return {
        firstUnit,
        secondUnit,
        byKeyFirst: await repository.getByKey(tx, first, 'billing/refund-window'),
        byKeySecond: await repository.getByKey(tx, second, 'billing/refund-window'),
        foreignId: await repository.getById(tx, first, secondUnit.id),
        refFirst: await repository.getRevisionByRef(tx, first, 'billing/refund-window@r1'),
        refSecond: await repository.getRevisionByRef(tx, second, 'billing/refund-window@r1'),
        listForeign: await repository.listRevisions(tx, first, secondUnit.id),
        searchFirst: await repository.search(tx, first, {}),
      };
    });
    expect(seen.byKeyFirst.ok && seen.byKeyFirst.value?.id).toBe(seen.firstUnit.id);
    expect(seen.byKeySecond.ok && seen.byKeySecond.value?.id).toBe(seen.secondUnit.id);
    expect(seen.foreignId.ok && seen.foreignId.value).toBeNull();
    expect(seen.refFirst.ok && seen.refFirst.value?.statement).toBe('first workspace statement');
    expect(seen.refSecond.ok && seen.refSecond.value?.statement).toBe('second workspace statement');
    expect(seen.listForeign.ok && seen.listForeign.value).toEqual([]);
    expect(seen.searchFirst.ok && seen.searchFirst.value.items.map((unit) => unit.id)).toEqual([
      seen.firstUnit.id,
    ]);
  });

  it('shows a staged revision to the review role only', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      const unit = await seedUnit(tx, workspaceId, { key: 'ops/rotation' });
      const published = await seedChangeset(tx);
      const staged = await seedChangeset(tx, { status: 'staged' });
      const first = await seedRevision(tx, unit.id, 1, {
        statement: 'published statement',
        changesetId: published.id,
      });
      const second = await seedRevision(tx, unit.id, 2, {
        statement: 'staged statement',
        changesetId: staged.id,
      });
      const readOf = async (role: 'read' | 'review') => {
        await setLocalRole(tx, role);
        return {
          list: await repository.listRevisions(tx, workspaceId, unit.id),
          byId: await repository.getRevisionById(tx, workspaceId, second),
          byRef: await repository.getRevisionByRef(tx, workspaceId, 'ops/rotation@r2'),
          unit: await repository.getById(tx, workspaceId, unit.id),
        };
      };
      return { first, second, read: await readOf('read'), review: await readOf('review') };
    });
    expect(seen.read.list.ok && seen.read.list.value.map((revision) => revision.id)).toEqual([
      seen.first,
    ]);
    expect(seen.read.byId.ok && seen.read.byId.value).toBeNull();
    expect(seen.read.byRef.ok && seen.read.byRef.value).toBeNull();
    expect(seen.read.unit.ok && seen.read.unit.value?.currentRevisionId).toBe(seen.first);
    expect(seen.review.list.ok && seen.review.list.value.map((revision) => revision.id)).toEqual([
      seen.first,
    ]);
    expect(seen.review.byId.ok && seen.review.byId.value?.id).toBe(seen.second);
    expect(seen.review.byRef.ok && seen.review.byRef.value?.statement).toBe('staged statement');
    expect(seen.review.unit.ok && seen.review.unit.value?.currentRevisionId).toBe(seen.first);
  });

  it('refuses a second revision with a number the unit already used', async () => {
    const codes = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      await repository.insertRevision(tx, revisionOf(unit.id, 1));
      await repository.insertRevision(tx, revisionOf(unit.id, 2));
      const duplicate = await failureCodeOf(repository.insertRevision(tx, revisionOf(unit.id, 2)));
      const older = await failureCodeOf(repository.insertRevision(tx, revisionOf(unit.id, 1)));
      const highest = await repository.maxRev(tx, unit.id);
      return { duplicate, older, highest };
    });
    expect(codes.duplicate).toBe('conflict');
    expect(codes.older).toBe('conflict');
    expect(codes.highest.ok && codes.highest.value).toBe(2);
  });

  it('refuses an accepted machine revision that records no reviewer before it reaches the table', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      const code = await failureCodeOf(
        repository.insertRevision(
          tx,
          revisionOf(unit.id, 1, { origin: 'machine', actor: 'run:seed' }),
        ),
      );
      await resetRole(tx);
      const stored = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM brain.ku_revision WHERE unit_id = ${unit.id}::uuid
      `.execute(txOf(tx));
      return { code, stored: stored.rows[0]?.count };
    });
    expect(seen.code).toBe('invariant_violated');
    expect(seen.stored).toBe(0);
  });

  it('accepts a machine revision that records its human reviewer', async () => {
    const stored = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      const revision = revisionOf(unit.id, 1, {
        origin: 'machine',
        actor: 'run:seed',
        reviewedBy: 'reviewer-1',
        reviewedAt: CREATED,
      });
      await repository.insertRevision(tx, revision);
      return repository.getRevisionById(tx, workspaceId, revision.id);
    });
    expect(stored.ok && stored.value?.origin).toBe('machine');
    expect(stored.ok && stored.value?.reviewedBy).toBe('reviewer-1');
  });

  it('reports the highest revision number across published and staged revisions to the review role only', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      const unit = await seedUnit(tx, workspaceId);
      const staged = await seedChangeset(tx, { status: 'staged' });
      await seedRevision(tx, unit.id, 1);
      await seedRevision(tx, unit.id, 2, { changesetId: staged.id });
      await setLocalRole(tx, 'review');
      const review = await repository.maxRev(tx, unit.id);
      await setLocalRole(tx, 'read');
      const read = await repository.maxRev(tx, unit.id);
      return { review, read };
    });
    expect(seen.review.ok && seen.review.value).toBe(2);
    expect(seen.read.ok).toBe(false);
    if (!seen.read.ok) {
      expect(seen.read.error.code).toBe('forbidden');
    }
  });

  it('stores evidence and lists it for a revision', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      const source = await seedSource(tx, workspaceId);
      const unit = await seedUnit(tx, workspaceId);
      const revisionId = await seedRevision(tx, unit.id, 1);
      await setLocalRole(tx, 'review');
      const live = evidenceOf(revisionId, source.id, { quote: 'refunds within fourteen days' });
      const withdrawn = evidenceOf(revisionId, source.id, {
        stance: 'contradicts',
        withdrawnAt: CREATED,
      });
      await repository.insertEvidence(tx, live);
      await repository.insertEvidence(tx, withdrawn);
      const reviewDefault = await repository.listEvidenceForRevision(tx, workspaceId, revisionId);
      const reviewAll = await repository.listEvidenceForRevision(tx, workspaceId, revisionId, {
        includeWithdrawn: true,
      });
      await setLocalRole(tx, 'read');
      const readDefault = await repository.listEvidenceForRevision(tx, workspaceId, revisionId);
      const readWithdrawn = await repository.listEvidenceForRevision(tx, workspaceId, revisionId, {
        includeWithdrawn: true,
      });
      return { live, withdrawn, reviewDefault, reviewAll, readDefault, readWithdrawn };
    });
    expect(seen.reviewDefault.ok && seen.reviewDefault.value.map((row) => row.id)).toEqual([
      seen.live.id,
    ]);
    expect(seen.reviewDefault.ok && seen.reviewDefault.value[0]?.quote).toBe(
      'refunds within fourteen days',
    );
    expect(seen.reviewAll.ok && seen.reviewAll.value.map((row) => row.id).sort()).toEqual(
      [seen.live.id, seen.withdrawn.id].sort(),
    );
    expect(seen.readDefault.ok && seen.readDefault.value.map((row) => row.id)).toEqual([
      seen.live.id,
    ]);
    expect(seen.readWithdrawn.ok).toBe(false);
    if (!seen.readWithdrawn.ok) {
      expect(seen.readWithdrawn.error.code).toBe('forbidden');
    }
  });

  it('hides the evidence of a staged revision from roles that read through the visibility functions', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      const source = await seedSource(tx, workspaceId);
      const unit = await seedUnit(tx, workspaceId);
      const staged = await seedChangeset(tx, { status: 'staged' });
      const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: staged.id });
      await seedEvidence(tx, revisionId, source.id);
      await setLocalRole(tx, 'review');
      const review = await repository.listEvidenceForRevision(tx, workspaceId, revisionId);
      await setLocalRole(tx, 'read');
      const read = await repository.listEvidenceForRevision(tx, workspaceId, revisionId);
      return { review, read };
    });
    expect(seen.review.ok && seen.review.value).toHaveLength(1);
    expect(seen.read.ok && seen.read.value).toEqual([]);
  });

  it('refuses to write units, revisions, evidence and relations on any role except review', async () => {
    const codes: (string | null)[] = [];
    for (const session of ['app', 'read', 'ingest'] as const) {
      codes.push(
        await rolledBackAs(session, async (tx) =>
          failureCodeOf(repository.insertUnit(tx, unitOf(WORKSPACE, 'billing/refunds'), IDENTITY)),
        ),
      );
      codes.push(
        await rolledBackAs(session, async (tx) =>
          failureCodeOf(repository.insertRevision(tx, revisionOf(WORKSPACE, 1))),
        ),
      );
      codes.push(
        await rolledBackAs(session, async (tx) =>
          failureCodeOf(repository.insertEvidence(tx, evidenceOf(WORKSPACE, WORKSPACE))),
        ),
      );
      codes.push(
        await rolledBackAs(session, async (tx) =>
          failureCodeOf(
            repository.insertRelation(tx, {
              fromUnitId: WORKSPACE,
              toUnitId: WORKSPACE,
              relation: 'supports',
              origin: 'human',
              changesetId: null,
              validFrom: null,
              validTo: null,
            }),
          ),
        ),
      );
    }
    expect(codes.every((code) => code === 'forbidden')).toBe(true);
  });

  it('changes the confidence of a unit and reports an unknown unit as not found', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'units');
      await setLocalRole(tx, 'review');
      const unit = unitOf(workspaceId, 'billing/refund-window');
      await repository.insertUnit(tx, unit, IDENTITY);
      await repository.updateUnit(tx, { ...unit, confidence: 'supported', updatedAt: AS_OF });
      const updated = await repository.getById(tx, workspaceId, unit.id);
      const missing = await failureCodeOf(
        repository.updateUnit(tx, { ...unit, id: idOf(), confidence: 'verified' }),
      );
      return { updated, missing };
    });
    expect(seen.updated.ok && seen.updated.value?.confidence).toBe('supported');
    expect(seen.updated.ok && seen.updated.value?.updatedAt).toBe(AS_OF);
    expect(seen.missing).toBe('not_found');
  });

  describe('search', () => {
    async function seedCatalogue(tx: Tx): Promise<string> {
      const workspaceId = await seedWorkspace(tx, 'catalogue');
      const other = await seedWorkspace(tx, 'catalogue');
      const refunds = await seedUnit(tx, workspaceId, {
        key: 'billing/refund-window',
        scope: { concepts: ['Refunds'] },
      });
      const disputes = await seedUnit(tx, workspaceId, { key: 'billing/dispute-window' });
      const rotation = await seedUnit(tx, workspaceId, {
        key: 'ops/rotation',
        flavour: 'decision',
      });
      const retired = await seedUnit(tx, workspaceId, { key: 'ops/retired-rule' });
      await seedUnit(tx, other, { key: 'billing/foreign-window' });
      for (const unit of [refunds, disputes, rotation]) {
        await seedRevision(tx, unit.id, 1);
      }
      await seedRevision(tx, retired.id, 1, { unitStatus: 'deprecated' });
      return workspaceId;
    }

    it('lists the units of one workspace in key order and follows the cursor to the end', async () => {
      const pages = await rolledBackAs('owner', async (tx) => {
        const workspaceId = await seedCatalogue(tx);
        await setLocalRole(tx, 'read');
        const first = await repository.search(tx, workspaceId, { limit: 3 });
        const second = await repository.search(tx, workspaceId, {
          limit: 3,
          cursor: first.ok ? (first.value.nextCursor ?? undefined) : undefined,
        });
        return { first, second };
      });
      expect(pages.first.ok && pages.first.value.items.map((unit) => unit.key)).toEqual([
        'billing/dispute-window',
        'billing/refund-window',
        'ops/retired-rule',
      ]);
      expect(pages.first.ok && pages.first.value.nextCursor).not.toBeNull();
      expect(pages.second.ok && pages.second.value.items.map((unit) => unit.key)).toEqual([
        'ops/rotation',
      ]);
      expect(pages.second.ok && pages.second.value.nextCursor).toBeNull();
    });

    it('filters by a fragment of the key, the flavour, the status and a scope member', async () => {
      const found = await rolledBackAs('owner', async (tx) => {
        const workspaceId = await seedCatalogue(tx);
        await setLocalRole(tx, 'read');
        const keys = async (query: Parameters<PgUnitRepository['search']>[2]) => {
          const outcome = await repository.search(tx, workspaceId, query);
          return outcome.ok ? outcome.value.items.map((unit) => unit.key) : outcome.error.code;
        };
        return {
          fragment: await keys({ q: 'WINDOW' }),
          flavour: await keys({ flavour: 'decision' }),
          deprecated: await keys({ status: 'deprecated' }),
          accepted: await keys({ status: 'accepted', limit: 2 }),
          scope: await keys({ scope: 'refunds' }),
        };
      });
      expect(found.fragment).toEqual(['billing/dispute-window', 'billing/refund-window']);
      expect(found.flavour).toEqual(['ops/rotation']);
      expect(found.deprecated).toEqual(['ops/retired-rule']);
      expect(found.accepted).toEqual(['billing/dispute-window', 'billing/refund-window']);
      expect(found.scope).toEqual(['billing/refund-window']);
    });
  });

  describe('relation expansion', () => {
    async function seedGraph(tx: Tx): Promise<{
      readonly workspaceId: string;
      readonly ids: Readonly<Record<string, string>>;
    }> {
      const workspaceId = await seedWorkspace(tx, 'graph');
      const other = await seedWorkspace(tx, 'graph');
      const ids: Record<string, string> = {};
      for (const name of ['a', 'b', 'c', 'd', 'e', 'expired', 'staged']) {
        const unit = await seedUnit(tx, workspaceId, { key: `graph/${name}` });
        ids[name] = unit.id;
      }
      ids['foreign'] = (await seedUnit(tx, other, { key: 'graph/foreign' })).id;
      const stagedChangeset = await seedChangeset(tx, { status: 'staged' });
      await seedRelation(tx, { from: ids['a'] ?? '', to: ids['b'] ?? '', relation: 'supports' });
      await seedRelation(tx, { from: ids['b'] ?? '', to: ids['c'] ?? '', relation: 'depends_on' });
      await seedRelation(tx, { from: ids['c'] ?? '', to: ids['d'] ?? '', relation: 'supports' });
      await seedRelation(tx, { from: ids['c'] ?? '', to: ids['a'] ?? '', relation: 'supports' });
      await seedRelation(tx, {
        from: ids['a'] ?? '',
        to: ids['e'] ?? '',
        relation: 'supports',
        status: 'retired',
      });
      await seedRelation(tx, {
        from: ids['a'] ?? '',
        to: ids['expired'] ?? '',
        relation: 'supports',
        validTo: '2026-01-01T00:00:00.000Z',
      });
      await seedRelation(tx, {
        from: ids['a'] ?? '',
        to: ids['staged'] ?? '',
        relation: 'supports',
        changesetId: stagedChangeset.id,
      });
      await seedRelation(tx, {
        from: ids['a'] ?? '',
        to: ids['foreign'] ?? '',
        relation: 'supports',
      });
      return { workspaceId, ids };
    }

    it('follows accepted relations for two hops and reports each unit with its shortest distance', async () => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const { workspaceId, ids } = await seedGraph(tx);
        await setLocalRole(tx, 'read');
        const one = await repository.expandRelations(tx, workspaceId, [ids['a'] ?? ''], 1, AS_OF);
        const two = await repository.expandRelations(tx, workspaceId, [ids['a'] ?? ''], 2, AS_OF);
        return { ids, one, two };
      });
      expect(seen.one.ok && seen.one.value).toEqual([
        { unitId: seen.ids['b'], hop: 1, relation: 'supports' },
      ]);
      expect(seen.two.ok && seen.two.value).toEqual([
        { unitId: seen.ids['b'], hop: 1, relation: 'supports' },
        { unitId: seen.ids['c'], hop: 2, relation: 'depends_on' },
      ]);
    });

    it('does not report the seed again when a relation leads back to it', async () => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const { workspaceId, ids } = await seedGraph(tx);
        await seedRelation(tx, { from: ids['b'] ?? '', to: ids['a'] ?? '', relation: 'supports' });
        await setLocalRole(tx, 'read');
        const outcome = await repository.expandRelations(
          tx,
          workspaceId,
          [ids['a'] ?? ''],
          2,
          AS_OF,
        );
        return { ids, outcome };
      });
      const reached = seen.outcome.ok ? seen.outcome.value.map((hop) => hop.unitId) : [];
      expect(reached).toEqual([seen.ids['b'], seen.ids['c']]);
    });

    it('skips retired, expired, unpublished and cross-workspace relations', async () => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const { workspaceId, ids } = await seedGraph(tx);
        await setLocalRole(tx, 'read');
        const outcome = await repository.expandRelations(
          tx,
          workspaceId,
          [ids['a'] ?? ''],
          2,
          AS_OF,
        );
        return { ids, outcome };
      });
      const reached = seen.outcome.ok ? seen.outcome.value.map((hop) => hop.unitId) : [];
      for (const name of ['e', 'expired', 'staged', 'foreign', 'd']) {
        expect(reached).not.toContain(seen.ids[name]);
      }
    });
  });
});

describe.skipIf(!databaseTestsConfigured())('PgUnitStatePort', () => {
  const port = new PgUnitStatePort();
  const repository = new PgUnitRepository();

  async function inReview<Seeded extends { readonly workspaceId: string }, Outcome>(
    seed: (tx: Tx) => Promise<Seeded>,
    act: (tx: Tx, seeded: Seeded) => Promise<Outcome>,
  ): Promise<Outcome> {
    return rolledBackAs('owner', async (tx) => {
      const seeded = await seed(tx);
      await setLocalRole(tx, 'review');
      return act(tx, seeded);
    });
  }

  it('locks units in ascending order without failing for repeated ids', async () => {
    const outcome = await inReview(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'state');
        const first = await seedUnit(tx, workspaceId);
        const second = await seedUnit(tx, workspaceId);
        return { workspaceId, unitIds: [second.id, first.id, second.id] };
      },
      async (tx, seeded) => port.lockUnits(tx, seeded.unitIds),
    );
    expect(outcome.ok).toBe(true);
  });

  it('marks units disputed and stale', async () => {
    const seen = await inReview(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'state');
        const disputed = await seedUnit(tx, workspaceId);
        const stale = await seedUnit(tx, workspaceId);
        return { workspaceId, disputed: disputed.id, stale: stale.id };
      },
      async (tx, seeded) => {
        await port.markDisputed(tx, [seeded.disputed]);
        await port.markStale(tx, [seeded.stale]);
        return {
          disputed: await repository.getById(tx, seeded.workspaceId, seeded.disputed),
          stale: await repository.getById(tx, seeded.workspaceId, seeded.stale),
        };
      },
    );
    expect(seen.disputed.ok && seen.disputed.value?.confidence).toBe('disputed');
    expect(seen.stale.ok && seen.stale.value?.confidence).toBe('stale');
  });

  it('returns a disputed unit to supported, or to verified when a human confirmed its revision', async () => {
    const seen = await inReview(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'state');
        const plain = await seedUnit(tx, workspaceId, { confidence: 'disputed' });
        await seedRevision(tx, plain.id, 1);
        const confirmed = await seedUnit(tx, workspaceId, { confidence: 'disputed' });
        await seedRevision(tx, confirmed.id, 1, { humanConfirmed: true });
        return { workspaceId, plain: plain.id, confirmed: confirmed.id };
      },
      async (tx, seeded) => {
        await port.clearDisputed(tx, [seeded.plain, seeded.confirmed]);
        return {
          plain: await repository.getById(tx, seeded.workspaceId, seeded.plain),
          confirmed: await repository.getById(tx, seeded.workspaceId, seeded.confirmed),
        };
      },
    );
    expect(seen.plain.ok && seen.plain.value?.confidence).toBe('supported');
    expect(seen.confirmed.ok && seen.confirmed.value?.confidence).toBe('verified');
  });

  it('keeps a unit disputed while live contradicting evidence remains and clears it once that evidence is withdrawn', async () => {
    const seen = await inReview(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'state');
        const source = await seedSource(tx, workspaceId);
        const contested = await seedUnit(tx, workspaceId, { confidence: 'disputed' });
        const contestedRevision = await seedRevision(tx, contested.id, 1);
        const settled = await seedUnit(tx, workspaceId, { confidence: 'disputed' });
        const settledRevision = await seedRevision(tx, settled.id, 1);
        return {
          workspaceId,
          source: source.id,
          contested: { unit: contested.id, revision: contestedRevision },
          settled: { unit: settled.id, revision: settledRevision },
        };
      },
      async (tx, seeded) => {
        await repository.insertEvidence(
          tx,
          evidenceOf(seeded.contested.revision, seeded.source, { stance: 'contradicts' }),
        );
        await repository.insertEvidence(
          tx,
          evidenceOf(seeded.settled.revision, seeded.source, {
            stance: 'contradicts',
            withdrawnAt: CREATED,
          }),
        );
        await port.clearDisputed(tx, [seeded.contested.unit, seeded.settled.unit]);
        return {
          contested: await repository.getById(tx, seeded.workspaceId, seeded.contested.unit),
          settled: await repository.getById(tx, seeded.workspaceId, seeded.settled.unit),
        };
      },
    );
    expect(seen.contested.ok && seen.contested.value?.confidence).toBe('disputed');
    expect(seen.settled.ok && seen.settled.value?.confidence).toBe('supported');
  });

  it('recomputes the effective classification from the evidence of the visible revision', async () => {
    const seen = await inReview(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'state');
        const confidential = await seedSource(tx, workspaceId, 'confidential');
        const tightened = await seedUnit(tx, workspaceId, { classification: 'internal' });
        const revision = await seedRevision(tx, tightened.id, 1);
        await seedEvidence(tx, revision, confidential.id);
        const untouched = await seedUnit(tx, workspaceId, { classification: 'internal' });
        await seedRevision(tx, untouched.id, 1);
        return { workspaceId, tightened: tightened.id, untouched: untouched.id };
      },
      async (tx, seeded) => {
        const outcome = await port.tighten(tx, [seeded.tightened, seeded.untouched]);
        return {
          seeded,
          rows: outcome.ok
            ? Object.fromEntries(
                outcome.value.map((row) => [row.unitId, row.effectiveClassification]),
              )
            : {},
        };
      },
    );
    expect(seen.rows[seen.seeded.tightened]).toBe('confidential');
    expect(seen.rows[seen.seeded.untouched]).toBe('internal');
  });

  it('refuses every state change on a role that cannot write units', async () => {
    const codes = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'state');
      const unit = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'read');
      const marked = await port.markStale(tx, [unit.id]);
      return marked.ok ? 'allowed' : marked.error.code;
    });
    expect(codes).toBe('forbidden');
    const tightened = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'state');
      const unit = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'read');
      const outcome = await port.tighten(tx, [unit.id]);
      return outcome.ok ? 'allowed' : outcome.error.code;
    });
    expect(tightened).toBe('forbidden');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgUnitRepository concurrent revisions', () => {
  const repository = new PgUnitRepository();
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

  it('makes a second transaction wait for the first one that stores the same revision number', async () => {
    const setup = connect();
    const setupUow = new PgUnitOfWork(setup.db);
    const workspaceId = await setupUow.run(async (tx) => seedWorkspace(tx, 'units-race'));
    try {
      const unit = await setupUow.run(async (tx) => seedUnit(tx, workspaceId));
      const inserted = createGate();
      const release = createGate();
      const holder = new PgUnitOfWork(connect().db)
        .run(async (tx) => {
          await setLocalRole(tx, 'review');
          await repository.insertRevision(tx, revisionOf(unit.id, 1));
          inserted.open();
          await release.passed;
          throw new HeldRollback(undefined);
        })
        .catch((error: unknown) => {
          if (!(error instanceof HeldRollback)) {
            throw error;
          }
        });
      await inserted.passed;
      const second = new PgUnitOfWork(connect().db)
        .run(async (tx) => {
          await setLocalRole(tx, 'review');
          const code = await failureCodeOf(repository.insertRevision(tx, revisionOf(unit.id, 1)));
          const stored = await sql<{ count: number }>`
            SELECT count(*)::int AS count FROM brain.ku_revision WHERE unit_id = ${unit.id}::uuid
          `.execute(txOf(tx));
          throw new HeldRollback({ code, count: stored.rows[0]?.count });
        })
        .catch((error: unknown) => {
          if (error instanceof HeldRollback) {
            return error.outcome as { code: string | null; count: number | undefined };
          }
          throw error;
        });
      expect(await settlesWithin(second, 400)).toBe(false);
      release.open();
      await holder;
      const outcome = await second;
      expect(outcome.code).toBeNull();
      expect(outcome.count).toBe(1);
    } finally {
      await setup.db.transaction().execute(async (trx) => purgeWorkspace(trx, workspaceId));
    }
  });
});
