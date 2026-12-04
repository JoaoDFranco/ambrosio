// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ok, type AppError, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { LearningCardService } from './cards';
import type {
  CardCandidateUnits,
  CardRepository,
  CardSources,
  StoredLearningCard,
} from './ports/digests';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

class MutableClock {
  current = new Date('2026-01-01T12:00:00.000Z');
  now(): Date {
    return this.current;
  }
}

class InMemoryCards implements CardRepository {
  readonly rows = new Map<string, StoredLearningCard>();

  list(_tx: Tx, workspaceId: string): Promise<Result<readonly StoredLearningCard[], AppError>> {
    return Promise.resolve(
      ok([...this.rows.values()].filter((row) => row.workspaceId === workspaceId)),
    );
  }

  get(
    _tx: Tx,
    _workspaceId: string,
    id: string,
  ): Promise<Result<StoredLearningCard | null, AppError>> {
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  insert(_tx: Tx, card: StoredLearningCard): Promise<void> {
    this.rows.set(card.id, card);
    return Promise.resolve();
  }

  save(_tx: Tx, card: StoredLearningCard): Promise<void> {
    this.rows.set(card.id, card);
    return Promise.resolve();
  }
}

class StaticCardSources implements CardSources {
  candidates: CardCandidateUnits = {
    units: [
      { unitId: 'unit-b', learnMarked: true, importance: 0.1, domainKey: 'other' },
      { unitId: 'unit-a', learnMarked: false, importance: 0.9, domainKey: 'scala' },
      { unitId: 'unit-c', learnMarked: false, importance: 0.1, domainKey: 'scala' },
      { unitId: 'unit-d', learnMarked: false, importance: 0.9, domainKey: 'other' },
    ],
    activeDomainKeys: ['scala'],
  };

  loadCandidateUnits(): Promise<Result<CardCandidateUnits, AppError>> {
    return Promise.resolve(ok(this.candidates));
  }
}

function build(): {
  service: LearningCardService;
  repo: InMemoryCards;
  clock: MutableClock;
} {
  const clock = new MutableClock();
  let counter = 0;
  const deps: AppDeps = {
    clock,
    ids: {
      next: () => {
        counter += 1;
        return `card-${String(counter).padStart(3, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
  const repo = new InMemoryCards();
  return {
    service: new LearningCardService(deps, { repo, sources: new StaticCardSources() }),
    repo,
    clock,
  };
}

describe('LearningCardService.ensureCards', () => {
  it('creates one card per eligible unit, due now, and none on a second call', async () => {
    const { service, repo, clock } = build();
    const first = await service.ensureCards(ctx);
    expect(first.ok && first.value.map((card) => card.unitId)).toEqual(['unit-a', 'unit-b']);
    const second = await service.ensureCards(ctx);
    expect(second.ok && second.value).toEqual([]);
    expect(repo.rows.size).toBe(2);
    for (const card of repo.rows.values()) {
      expect(card.dueAt).toBe(clock.now().toISOString());
    }
  });
});

describe('LearningCardService.due', () => {
  it('returns only cards due at or before now, ordered by due date then id', async () => {
    const { service, repo, clock } = build();
    const base = {
      workspaceId: ctx.workspaceId,
      fsrsState: {
        due: clock.now().toISOString(),
        stability: 0,
        difficulty: 0,
        elapsed_days: 0,
        scheduled_days: 0,
        reps: 0,
        lapses: 0,
        state: 0,
      },
    };
    await repo.insert({} as Tx, {
      ...base,
      id: 'b',
      unitId: 'u1',
      dueAt: '2026-01-01T10:00:00.000Z',
    });
    await repo.insert({} as Tx, {
      ...base,
      id: 'a',
      unitId: 'u2',
      dueAt: '2026-01-01T10:00:00.000Z',
    });
    await repo.insert({} as Tx, {
      ...base,
      id: 'c',
      unitId: 'u3',
      dueAt: '2026-01-01T09:00:00.000Z',
    });
    await repo.insert({} as Tx, {
      ...base,
      id: 'd',
      unitId: 'u4',
      dueAt: '2026-01-01T12:00:00.000Z',
    });
    await repo.insert({} as Tx, {
      ...base,
      id: 'e',
      unitId: 'u5',
      dueAt: '2026-01-01T12:00:01.000Z',
    });

    const result = await service.due(ctx, { limit: 10 });
    expect(result.ok && result.value.map((card) => card.id)).toEqual(['c', 'a', 'b', 'd']);
    const limited = await service.due(ctx, { limit: 2 });
    expect(limited.ok && limited.value.map((card) => card.id)).toEqual(['c', 'a']);
  });

  it('rejects an invalid limit', async () => {
    const { service } = build();
    const result = await service.due(ctx, { limit: -1 });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('LearningCardService.review', () => {
  it('schedules a good rating later than an again rating', async () => {
    const { service, repo } = build();
    await service.ensureCards(ctx);
    const [first, second] = [...repo.rows.values()];
    if (first === undefined || second === undefined) {
      throw new Error('cards were not created');
    }
    const again = await service.review(ctx, first.id, 'again');
    const good = await service.review(ctx, second.id, 'good');
    if (!again.ok || !good.ok) {
      throw new Error('review failed');
    }
    expect(new Date(good.value.dueAt).getTime()).toBeGreaterThan(
      new Date(again.value.dueAt).getTime(),
    );
    expect(repo.rows.get(first.id)?.dueAt).toBe(again.value.dueAt);
  });

  it('returns not_found for an unknown card', async () => {
    const { service } = build();
    const result = await service.review(ctx, 'missing', 'good');
    expect(!result.ok && result.error.code).toBe('not_found');
  });

  it('returns validation_failed for an invalid rating', async () => {
    const { service } = build();
    await service.ensureCards(ctx);
    const result = await service.review(ctx, 'card-001', 'perfect');
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});
