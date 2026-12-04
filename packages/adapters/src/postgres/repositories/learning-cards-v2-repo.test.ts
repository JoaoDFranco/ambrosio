// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';

import type { Tx } from '@ambrosio/app-kit';
import type { StoredCardV2 } from '@ambrosio/app-learning';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { seedRevision, seedUnit, seedWorkspace } from './knowledge-db-test.js';
import { PgLearningCardsV2Repository, decodeCardState } from './learning-cards-v2-repo.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const WORKSPACE = '00000000-0000-4000-8000-0000000fa002';
const CREATED = new Date('2030-03-01T00:00:00.000Z');
const FRONT = {
  mode: 'active-recall',
  prompt: 'What is the refund window?',
  answer: '30 days',
} as const;

function fsrs(stability: number): StoredCardV2['fsrsState'] {
  return {
    due: '2030-03-10T00:00:00.000Z',
    stability,
    difficulty: 4,
    elapsed_days: 1,
    scheduled_days: 9,
    reps: 2,
    lapses: 0,
    state: 2,
    last_review: '2030-03-01T00:00:00.000Z',
  };
}

describe('learning card state decoding', () => {
  it('reads a bare scheduling state written before the envelope existed', () => {
    const decoded = decodeCardState(fsrs(3));
    expect(decoded.ok && decoded.value.workspaceId).toBe('');
    expect(decoded.ok && decoded.value.fsrs.stability).toBe(3);
  });

  it('rejects scheduling state of another shape', () => {
    const decoded = decodeCardState({ unexpected: true });
    expect(!decoded.ok && decoded.error.code).toBe('schema_mismatch');
  });
});

describe('the revision-bound card repository source', () => {
  it('never references the knowledge schema or the use ledger', () => {
    const source = readFileSync(new URL('./learning-cards-v2-repo.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/brain\./);
    expect(source).not.toMatch(/work\.use_ledger/);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgLearningCardsV2Repository', () => {
  const repository = new PgLearningCardsV2Repository({ now: () => CREATED });

  type Seeded = {
    readonly unitId: string;
    readonly rev1: string;
    readonly rev2: string;
  };

  async function seedUnitWithRevisions(tx: Tx, key: string): Promise<Seeded> {
    const workspaceId = await seedWorkspace(tx, 'cardsv2');
    const unit = await seedUnit(tx, workspaceId, { key });
    const rev1 = await seedRevision(tx, unit.id, 1);
    const rev2 = await seedRevision(tx, unit.id, 2);
    return { unitId: unit.id, rev1, rev2 };
  }

  function input(seed: Seeded, key: string, revision: 1 | 2, studyProjectId: string | null = null) {
    return {
      workspaceId: WORKSPACE,
      unitId: seed.unitId,
      unitRevisionId: revision === 1 ? seed.rev1 : seed.rev2,
      unitKey: key,
      rev: revision,
      studyProjectId,
      front: FRONT,
    };
  }

  async function seedProject(tx: Tx, slug: string): Promise<string> {
    const result = await sql<{ id: string }>`
      INSERT INTO brain.project (slug, title, para_kind, template)
      VALUES (${slug}, 'Study project', 'project', 'feature')
      RETURNING id
    `.execute(txOf(tx));
    const id = result.rows[0]?.id;
    if (id === undefined) {
      throw new Error('project was not created');
    }
    return id;
  }

  it('creates one active card per unit and returns the existing card unchanged', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seed = await seedUnitWithRevisions(tx, 'cardsv2/one');
      const first = await repository.ensureCard(tx, input(seed, 'cardsv2/one', 1));
      const again = await repository.ensureCard(tx, {
        ...input(seed, 'cardsv2/one', 2),
        front: { ...FRONT, prompt: 'changed' },
      });
      return { seed, first, again };
    });
    expect(seen.first.ok && seen.first.value.unitRevisionId).toBe(seen.seed.rev1);
    expect(seen.first.ok && seen.first.value.front).toEqual(FRONT);
    expect(seen.first.ok && seen.first.value.dueAt).toBe(CREATED.toISOString());
    expect(seen.first.ok && seen.first.value.suspendedAt).toBeNull();
    expect(seen.again.ok && seen.again.value.id).toBe(seen.first.ok && seen.first.value.id);
    expect(seen.again.ok && seen.again.value.rev).toBe(1);
    expect(seen.again.ok && seen.again.value.front.prompt).toBe(FRONT.prompt);
  });

  it('suspends the card of a superseded revision and allows a card for the next revision', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seed = await seedUnitWithRevisions(tx, 'cardsv2/two');
      const first = await repository.ensureCard(tx, input(seed, 'cardsv2/two', 1));
      const suspended = await repository.suspendForUnit(
        tx,
        seed.unitId,
        '2030-03-02T00:00:00.000Z',
      );
      const none = await repository.suspendForUnit(tx, seed.unitId, '2030-03-02T00:00:00.000Z');
      const second = await repository.ensureCard(tx, input(seed, 'cardsv2/two', 2));
      const old = first.ok ? await repository.get(tx, first.value.id) : null;
      return { first, suspended, none, second, old, seed };
    });
    expect(seen.suspended.ok && seen.suspended.value).toEqual([
      seen.first.ok && seen.first.value.id,
    ]);
    expect(seen.none.ok && seen.none.value).toEqual([]);
    expect(seen.second.ok && seen.second.value.rev).toBe(2);
    expect(seen.second.ok && seen.second.value.unitRevisionId).toBe(seen.seed.rev2);
    expect(seen.old?.ok && seen.old.value?.suspendedAt).toBe('2030-03-02T00:00:00.000Z');
  });

  it('lists only cards that are due, not suspended and in the asked study project', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const projectId = await seedProject(tx, 'cards-v2-study');
      const a = await seedUnitWithRevisions(tx, 'cardsv2/a');
      const b = await seedUnitWithRevisions(tx, 'cardsv2/b');
      const c = await seedUnitWithRevisions(tx, 'cardsv2/c');
      const cardA = await repository.ensureCard(tx, input(a, 'cardsv2/a', 1, projectId));
      const cardB = await repository.ensureCard(tx, input(b, 'cardsv2/b', 1));
      await repository.ensureCard(tx, input(c, 'cardsv2/c', 1, projectId));
      await repository.suspendForUnit(tx, c.unitId, '2030-03-01T00:00:00.000Z');
      if (cardA.ok) {
        await repository.review(tx, cardA.value.id, fsrs(2), new Date('2030-03-05T00:00:00.000Z'));
      }
      const now = new Date('2030-03-06T00:00:00.000Z');
      return {
        cardA,
        cardB,
        all: await repository.due(tx, WORKSPACE, now, 10),
        project: await repository.due(tx, WORKSPACE, now, 10, projectId),
        limited: await repository.due(tx, WORKSPACE, now, 1),
        early: await repository.due(tx, WORKSPACE, new Date('2030-02-01T00:00:00.000Z'), 10),
        otherWorkspace: await repository.due(tx, uuidOf(1), now, 10),
      };
    });
    const ids = (result: typeof seen.all): readonly string[] =>
      result.ok ? result.value.map((card) => card.id) : [];
    const idA = seen.cardA.ok ? seen.cardA.value.id : '';
    const idB = seen.cardB.ok ? seen.cardB.value.id : '';
    expect(ids(seen.all)).toEqual([idB, idA]);
    expect(ids(seen.project)).toEqual([idA]);
    expect(ids(seen.limited)).toHaveLength(1);
    expect(ids(seen.early)).toEqual([]);
    expect(ids(seen.otherWorkspace)).toEqual([]);
  });

  it('writes scheduling columns only and leaves the knowledge rows untouched', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seed = await seedUnitWithRevisions(tx, 'cardsv2/review');
      const card = await repository.ensureCard(tx, input(seed, 'cardsv2/review', 1));
      const snapshot = async (): Promise<unknown> => {
        const units = await sql`
          SELECT to_jsonb(u) AS row FROM brain.knowledge_unit u WHERE u.id = ${seed.unitId}::uuid
        `.execute(txOf(tx));
        const revisions = await sql`
          SELECT to_jsonb(r) AS row FROM brain.ku_revision r WHERE r.unit_id = ${seed.unitId}::uuid ORDER BY r.rev
        `.execute(txOf(tx));
        return { units: units.rows, revisions: revisions.rows };
      };
      const before = await snapshot();
      const reviewed = card.ok
        ? await repository.review(tx, card.value.id, fsrs(6), new Date('2030-03-10T00:00:00.000Z'))
        : null;
      const after = await snapshot();
      const stored = card.ok ? await repository.get(tx, card.value.id) : null;
      return { before, after, reviewed, stored, card };
    });
    expect(seen.reviewed?.ok).toBe(true);
    expect(seen.after).toEqual(seen.before);
    const stored = seen.stored?.ok ? seen.stored.value : null;
    expect(stored?.fsrsState.stability).toBe(6);
    expect(stored?.dueAt).toBe('2030-03-10T00:00:00.000Z');
    expect(stored?.front).toEqual(FRONT);
    expect(stored?.unitKey).toBe('cardsv2/review');
  });

  it('refuses to review a suspended card or an unknown card', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const seed = await seedUnitWithRevisions(tx, 'cardsv2/suspended');
      const card = await repository.ensureCard(tx, input(seed, 'cardsv2/suspended', 1));
      await repository.suspendForUnit(tx, seed.unitId, '2030-03-02T00:00:00.000Z');
      return {
        suspended: card.ok ? await repository.review(tx, card.value.id, fsrs(1), CREATED) : null,
        unknown: await repository.review(tx, uuidOf(999), fsrs(1), CREATED),
        invalid: await repository.review(tx, 'not-an-id', fsrs(1), CREATED),
      };
    });
    expect(seen.suspended && !seen.suspended.ok && seen.suspended.error.code).toBe('not_found');
    expect(!seen.unknown.ok && seen.unknown.error.code).toBe('not_found');
    expect(!seen.invalid.ok && seen.invalid.error.code).toBe('validation_failed');
  });
});

function uuidOf(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}
