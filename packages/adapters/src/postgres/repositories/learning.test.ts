// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredDigest, StoredLearningCard, StoredRetrospective } from '@ambrosio/app-learning';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { seedRevision, seedUnit, seedWorkspace } from './knowledge-db-test.js';
import { PgCardRepository, PgDigestRepository, PgLearningRepository } from './learning.js';
import { PgLearningCardsV2Repository } from './learning-cards-v2-repo.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';
import { RepositoryFailure } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];
const WORKSPACE = '00000000-0000-4000-8000-0000000fa002';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function retrospective(
  n: number,
  overrides: Partial<StoredRetrospective> = {},
): StoredRetrospective {
  return {
    id: uuid(n),
    workspaceId: WORKSPACE,
    workItemId: uuid(n + 1000),
    summary: '',
    deviations: [],
    gaps: {
      knowledgeUsed: [],
      knowledgeMissing: [],
      gapQuestions: [],
      followUpDrafts: [],
      humanReflections: [],
      jobError: null,
    },
    proposalIds: [],
    studyItemIds: [],
    status: 'draft',
    decided: false,
    ...overrides,
  };
}

function digest(n: number, text: string, period = '2030-03-01'): StoredDigest {
  return {
    id: uuid(n),
    workspaceId: WORKSPACE,
    kind: 'daily',
    period,
    content: { prose: text, proseUnavailable: false } as unknown as StoredDigest['content'],
    createdAt: '2030-03-01T08:00:00.000Z',
  };
}

function fsrs(stability: number): StoredLearningCard['fsrsState'] {
  return {
    due: '2030-03-02T00:00:00.000Z',
    stability,
    difficulty: 5,
    elapsed_days: 0,
    scheduled_days: 1,
    reps: 1,
    lapses: 0,
    state: 1,
  };
}

async function failureOf(work: Promise<unknown>): Promise<RepositoryFailure | null> {
  try {
    await work;
    return null;
  } catch (error) {
    return error instanceof RepositoryFailure ? error : null;
  }
}

describe.skipIf(!databaseUrl)('PgLearningRepository', () => {
  const repository = new PgLearningRepository();

  it('starts a retrospective once per work item and returns the existing row afterwards', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const first = await repository.startRetrospectiveIfAbsent(tx, retrospective(1));
      const second = await repository.startRetrospectiveIfAbsent(
        tx,
        retrospective(2, { workItemId: uuid(1001), summary: 'ignored' }),
      );
      return { first, second, all: await repository.listRetrospectives(tx, WORKSPACE) };
    });
    expect(seen.first.ok && seen.first.value.created).toBe(true);
    expect(seen.second.ok && seen.second.value.created).toBe(false);
    expect(seen.second.ok && seen.second.value.row.id).toBe(uuid(1));
    expect(
      seen.all.ok && seen.all.value.filter((row) => row.workItemId === uuid(1001)),
    ).toHaveLength(1);
  });

  it('saves a retrospective with its gaps, proposals and decided state', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      await repository.startRetrospectiveIfAbsent(tx, retrospective(3));
      await repository.saveRetrospective(
        tx,
        retrospective(3, {
          summary: 'what happened',
          status: 'decided',
          decided: true,
          proposalIds: [uuid(77)],
          gaps: {
            knowledgeUsed: ['unit-a'],
            knowledgeMissing: ['unit-b'],
            gapQuestions: ['why?'],
            followUpDrafts: [],
            humanReflections: [],
            jobError: null,
          },
        }),
      );
      return {
        byId: await repository.getRetrospective(tx, WORKSPACE, uuid(3)),
        byWorkItem: await repository.findRetrospectiveByWorkItem(tx, WORKSPACE, uuid(1003)),
        missing: await repository.getRetrospective(tx, WORKSPACE, uuid(404)),
      };
    });
    expect(seen.byId.ok && seen.byId.value?.summary).toBe('what happened');
    expect(seen.byId.ok && seen.byId.value?.decided).toBe(true);
    expect(seen.byId.ok && seen.byId.value?.gaps.knowledgeUsed).toEqual(['unit-a']);
    expect(seen.byWorkItem?.proposalIds).toEqual([uuid(77)]);
    expect(seen.missing.ok && seen.missing.value).toBeNull();
  });

  it('reads a failed retrospective back as failed and not as decided', async () => {
    const row = await rolledBackAs('app', async (tx) => {
      const placeholder = retrospective(4);
      await repository.startRetrospectiveIfAbsent(tx, placeholder);
      await repository.saveRetrospective(tx, {
        ...placeholder,
        status: 'failed',
        gaps: { ...placeholder.gaps, jobError: 'model unavailable' },
      });
      return repository.findRetrospectiveByWorkItem(tx, WORKSPACE, placeholder.workItemId);
    });
    expect(row?.status).toBe('failed');
    expect(row?.decided).toBe(false);
    expect(row?.gaps.jobError).toBe('model unavailable');
  });

  it('saves topics and study items and moves a study item through its statuses', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      await repository.saveTopic(tx, {
        id: uuid(10),
        name: 'Concurrency',
        parentId: null,
        level: 2,
        evidence: [{ phrase: 'race', pullRequestRefs: ['example-org/example-repo#1'] }],
      });
      await repository.saveTopic(tx, {
        id: uuid(11),
        name: 'Locks',
        parentId: uuid(10),
        level: null,
        evidence: [],
      });
      await repository.saveTopic(tx, {
        id: uuid(10),
        name: 'Concurrency',
        parentId: null,
        level: 3,
        evidence: [],
      });
      const item = {
        id: uuid(20),
        topicId: uuid(11),
        resourceKind: 'book' as const,
        ref: 'a book',
        reason: 'gap',
        status: 'suggested' as const,
      };
      await repository.saveStudyItem(tx, item);
      await repository.saveStudyItem(tx, { ...item, status: 'in_progress' });
      const inProgress = await repository.getStudyItem(tx, WORKSPACE, uuid(20));
      await repository.saveStudyItem(tx, { ...item, status: 'dismissed' });
      return {
        topics: await repository.listTopics(tx),
        topic: await repository.getTopic(tx, WORKSPACE, uuid(10)),
        inProgress,
        items: await repository.listStudyItems(tx),
      };
    });
    expect(
      seen.topics.ok &&
        seen.topics.value.filter((topic) => [uuid(10), uuid(11)].includes(topic.id)),
    ).toHaveLength(2);
    expect(seen.topic.ok && seen.topic.value?.level).toBe(3);
    expect(seen.inProgress.ok && seen.inProgress.value?.status).toBe('in_progress');
    expect(seen.items.ok && seen.items.value.find((item) => item.id === uuid(20))?.status).toBe(
      'dismissed',
    );
  });

  it('refuses a study item for an unknown topic', async () => {
    const failure = await failureOf(
      rolledBackAs('app', async (tx) => {
        await repository.saveStudyItem(tx, {
          id: uuid(21),
          topicId: uuid(9999),
          resourceKind: 'book',
          ref: 'a book',
          reason: 'gap',
          status: 'suggested',
        });
      }),
    );
    expect(failure?.failure.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseUrl)('PgDigestRepository', () => {
  const repository = new PgDigestRepository();

  it('keeps one digest per kind and period holding the latest content', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      await repository.save(tx, digest(30, 'first'));
      await repository.save(tx, digest(31, 'second'));
      await repository.save(tx, digest(32, 'other period', '2030-03-02'));
      return {
        found: await repository.find(tx, WORKSPACE, 'daily', '2030-03-01'),
        missing: await repository.find(tx, WORKSPACE, 'weekly', '2030-03-01'),
        daily: await repository.list(tx, WORKSPACE, { kind: 'daily' }),
        weekly: await repository.list(tx, WORKSPACE, { kind: 'weekly' }),
      };
    });
    const found = seen.found.ok ? seen.found.value : null;
    expect((found?.content as unknown as { prose: string }).prose).toBe('second');
    expect(found?.id).toBe(uuid(31));
    expect(seen.missing.ok && seen.missing.value).toBeNull();
    expect(seen.daily.ok && seen.daily.value.map((row) => row.period)).toEqual([
      '2030-03-02',
      '2030-03-01',
    ]);
    expect(
      seen.weekly.ok && seen.weekly.value.filter((row) => row.period.startsWith('2030-03')),
    ).toEqual([]);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgCardRepository', () => {
  const repository = new PgCardRepository();
  const bound = new PgLearningCardsV2Repository({
    now: () => new Date('2030-03-01T00:00:00.000Z'),
  });

  async function seedSuspendedCard(tx: Tx, key: string): Promise<string> {
    const workspaceId = await seedWorkspace(tx, 'cards');
    const unit = await seedUnit(tx, workspaceId, { key });
    const revisionId = await seedRevision(tx, unit.id, 1);
    const ensured = await bound.ensureCard(tx, {
      workspaceId: WORKSPACE,
      unitId: unit.id,
      unitRevisionId: revisionId,
      unitKey: key,
      rev: 1,
      studyProjectId: null,
      front: { mode: 'active-recall', prompt: 'p', answer: 'a' },
    });
    expect(ensured.ok).toBe(true);
    await bound.suspendForUnit(tx, unit.id, '2030-03-01T00:00:00.000Z');
    return unit.id;
  }

  it('inserts an active card on the revision of the unit and refuses a second active card', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unitId = await seedSuspendedCard(tx, 'cards/one');
      const card: StoredLearningCard = {
        id: uuid(40),
        workspaceId: WORKSPACE,
        unitId,
        fsrsState: fsrs(1),
        dueAt: '2030-03-02T00:00:00.000Z',
      };
      await repository.insert(tx, card);
      const stored = await repository.get(tx, WORKSPACE, uuid(40));
      const second = await failureOf(repository.insert(tx, { ...card, id: uuid(41) }));
      return { stored, second, unitId };
    });
    expect(seen.stored.ok && seen.stored.value?.unitId).toBe(seen.unitId);
    expect(seen.stored.ok && seen.stored.value?.fsrsState.stability).toBe(1);
    expect(seen.second?.failure.code).toBe('conflict');
  });

  it('refuses a card for a unit that never had a revision-bound card', async () => {
    const failure = await rolledBackAs('app', async (tx) =>
      failureOf(
        repository.insert(tx, {
          id: uuid(42),
          workspaceId: WORKSPACE,
          unitId: uuid(4242),
          fsrsState: fsrs(1),
          dueAt: '2030-03-02T00:00:00.000Z',
        }),
      ),
    );
    expect(failure?.failure.code).toBe('validation_failed');
  });

  it('saves scheduling changes and hides a suspended card unless asked', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unitId = await seedSuspendedCard(tx, 'cards/two');
      const card: StoredLearningCard = {
        id: uuid(43),
        workspaceId: WORKSPACE,
        unitId,
        fsrsState: fsrs(1),
        dueAt: '2030-03-02T00:00:00.000Z',
      };
      await repository.insert(tx, card);
      await repository.save(tx, { ...card, fsrsState: fsrs(4), dueAt: '2030-03-09T00:00:00.000Z' });
      const saved = await repository.get(tx, WORKSPACE, uuid(43));
      await sql`UPDATE public.learning_card SET suspended_at = now() WHERE id = ${uuid(43)}::uuid`.execute(
        txOf(tx),
      );
      return {
        saved,
        hidden: await repository.get(tx, WORKSPACE, uuid(43)),
        listed: await repository.list(tx, WORKSPACE),
        shown: await repository.get(tx, WORKSPACE, uuid(43), { includeSuspended: true }),
      };
    });
    expect(seen.saved.ok && seen.saved.value?.fsrsState.stability).toBe(4);
    expect(seen.saved.ok && seen.saved.value?.dueAt).toBe('2030-03-09T00:00:00.000Z');
    expect(seen.hidden.ok && seen.hidden.value).toBeNull();
    expect(seen.listed.ok && seen.listed.value.some((row) => row.id === uuid(43))).toBe(false);
    expect(seen.shown.ok && seen.shown.value?.id).toBe(uuid(43));
  });
});
