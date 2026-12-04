// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { LessonCandidateV2 } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { PgLessonCandidatesRepository } from './lesson-candidates-repo.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const CTX = {} as unknown as UseCaseContext;
const NOW = '2026-06-01T00:00:00.000Z';

let counter = 0;

function nextId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0x1e5000 + counter).toString(16).padStart(12, '0')}`;
}

function candidateOf(
  trigger: string,
  workItemId: string,
  overrides: Partial<LessonCandidateV2> = {},
): LessonCandidateV2 {
  return {
    id: nextId(),
    trigger,
    action: 'run the migration check first',
    observedOutcome: 'the deploy passed',
    limits: null,
    signalType: 'ci',
    authorityClass: 'synthetic',
    workItemIds: [workItemId],
    positiveWorkItemIds: [workItemId],
    episodeIds: [nextId()],
    fromRetry: false,
    passedHeldOutEval: false,
    status: 'open',
    createdAt: NOW,
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgLessonCandidatesRepository', () => {
  const lessons = new PgLessonCandidatesRepository();

  it('keeps one candidate with a positive count of one when the same work item is observed five times', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'dream');
      const trigger = `trigger-${nextId()}`;
      const workItem = nextId();
      const first = candidateOf(trigger, workItem);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const stored = await lessons.findByIdentity(tx, CTX, { trigger, action: first.action });
        const base = stored.ok && stored.value !== null ? stored.value : first;
        await lessons.save(tx, CTX, {
          ...base,
          fromRetry: true,
          episodeIds: [...base.episodeIds, nextId()],
        });
      }
      const rows = await sql<{ count: number; positive: number }>`
        SELECT count(*) OVER ()::int AS count, positive_work_items AS positive
        FROM work.lesson_candidate WHERE trigger = ${trigger}
      `.execute(txOf(tx));
      return {
        rows: rows.rows,
        found: await lessons.findByIdentity(tx, CTX, { trigger, action: first.action }),
        workItem,
      };
    });
    expect(seen.rows).toEqual([{ count: 1, positive: 1 }]);
    expect(seen.found.ok && seen.found.value?.positiveWorkItemIds).toEqual([seen.workItem]);
    expect(seen.found.ok && seen.found.value?.episodeIds).toHaveLength(6);
    expect(seen.found.ok && seen.found.value?.fromRetry).toBe(true);
  });

  it('merges a candidate saved under a new id into the stored one with the same trigger and action', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'dream');
      const trigger = `trigger-${nextId()}`;
      const one = candidateOf(trigger, nextId());
      const two = candidateOf(trigger, nextId());
      await lessons.save(tx, CTX, one);
      await lessons.save(tx, CTX, two);
      const open = await lessons.listOpen(tx);
      return { one, two, open };
    });
    const matching = seen.open.ok
      ? seen.open.value.filter((row) => row.trigger === seen.one.trigger)
      : [];
    expect(matching).toHaveLength(1);
    expect(matching[0]?.id).toBe(seen.one.id);
    expect(matching[0]?.workItemIds).toEqual(
      [...seen.one.workItemIds, ...seen.two.workItemIds].sort(),
    );
  });

  it('makes a candidate eligible once a second positive work item arrives or a held-out evaluation passes', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'dream');
      const single = candidateOf(`single-${nextId()}`, nextId());
      const pair = candidateOf(`pair-${nextId()}`, nextId());
      const heldOut = candidateOf(`held-${nextId()}`, nextId(), { passedHeldOutEval: true });
      for (const candidate of [single, pair, heldOut]) {
        await lessons.save(tx, CTX, candidate);
      }
      const before = await lessons.listEligible(tx);
      const second = nextId();
      await lessons.save(tx, CTX, {
        ...pair,
        workItemIds: [...pair.workItemIds, second],
        positiveWorkItemIds: [...pair.positiveWorkItemIds, second],
      });
      const after = await lessons.listEligible(tx);
      return { single, pair, heldOut, before, after };
    });
    const triggers = (result: typeof seen.before): string[] =>
      result.ok ? result.value.map((row) => row.trigger) : [];
    expect(triggers(seen.before)).toContain(seen.heldOut.trigger);
    expect(triggers(seen.before)).not.toContain(seen.pair.trigger);
    expect(triggers(seen.after)).toContain(seen.pair.trigger);
    expect(triggers(seen.after)).not.toContain(seen.single.trigger);
    const held = seen.after.ok
      ? seen.after.value.find((row) => row.trigger === seen.heldOut.trigger)
      : undefined;
    expect(held?.passedHeldOutEval).toBe(true);
    expect(held?.workItemIds).toEqual(seen.heldOut.workItemIds);
  });

  it('archives open candidates older than ninety days, keeps their counts and does not reopen them on a later save', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'dream');
      const old = candidateOf(`old-${nextId()}`, nextId(), {
        createdAt: '2026-02-28T00:00:00.000Z',
      });
      const recent = candidateOf(`recent-${nextId()}`, nextId(), {
        createdAt: '2026-04-15T00:00:00.000Z',
      });
      await lessons.save(tx, CTX, old);
      await lessons.save(tx, CTX, recent);
      const archived = await lessons.archiveOlderThan(tx, '2026-03-03T00:00:00.000Z');
      const stored = await lessons.findByIdentity(tx, CTX, {
        trigger: old.trigger,
        action: old.action,
      });
      const open = await lessons.listOpen(tx);
      const reopened = await lessons.save(tx, CTX, { ...old, status: 'open' });
      const afterSave = await lessons.findByIdentity(tx, CTX, {
        trigger: old.trigger,
        action: old.action,
      });
      return { old, recent, archived, stored, open, reopened, afterSave };
    });
    expect(seen.archived.ok && seen.archived.value >= 1).toBe(true);
    expect(seen.stored.ok && seen.stored.value?.status).toBe('archived');
    expect(seen.stored.ok && seen.stored.value?.positiveWorkItemIds).toEqual(
      seen.old.positiveWorkItemIds,
    );
    const openTriggers = seen.open.ok ? seen.open.value.map((row) => row.trigger) : [];
    expect(openTriggers).toContain(seen.recent.trigger);
    expect(openTriggers).not.toContain(seen.old.trigger);
    expect(seen.reopened.ok).toBe(true);
    expect(seen.afterSave.ok && seen.afterSave.value?.status).toBe('archived');
  });

  it('lists promoted candidates by the period of their creation date and refuses a malformed period', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'dream');
      const may = candidateOf(`may-${nextId()}`, nextId(), {
        status: 'promoted',
        createdAt: '2026-05-10T12:00:00.000Z',
      });
      const june = candidateOf(`june-${nextId()}`, nextId(), {
        status: 'promoted',
        createdAt: '2026-06-10T12:00:00.000Z',
      });
      await lessons.save(tx, CTX, may);
      await lessons.save(tx, CTX, june);
      return {
        may,
        june,
        month: await lessons.listPromoted(tx, CTX, '2026-05'),
        year: await lessons.listPromoted(tx, CTX, '2026'),
        bad: await lessons.listPromoted(tx, CTX, "2026'; DROP TABLE x"),
      };
    });
    const triggers = (result: typeof seen.month): string[] =>
      result.ok ? result.value.map((row) => row.trigger) : [];
    expect(triggers(seen.month)).toContain(seen.may.trigger);
    expect(triggers(seen.month)).not.toContain(seen.june.trigger);
    expect(triggers(seen.year)).toEqual(
      expect.arrayContaining([seen.may.trigger, seen.june.trigger]),
    );
    expect(!seen.bad.ok && seen.bad.error.code).toBe('validation_failed');
  });
});
