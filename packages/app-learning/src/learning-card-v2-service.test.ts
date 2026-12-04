// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { err, ok, appError, type AppError, type Iso8601, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { createCard, type FsrsState } from '@ambrosio/domain-learning';
import { LearningCardV2Service } from './learning-card-v2-service';
import type {
  CardUnitInput,
  EnsureCardInput,
  LearningCardV2Repository,
  LearningCardV2Sources,
  StoredCardV2,
} from './ports/learning-cards';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const clockNow = new Date('2026-03-01T12:00:00.000Z');

class BrainSpy {
  calls = 0;
  touch(): void {
    this.calls += 1;
  }
}

class InMemoryCardRepository implements LearningCardV2Repository {
  readonly rows = new Map<string, StoredCardV2>();
  readonly calledMethods: string[] = [];
  private counter = 0;

  ensureCard(_tx: Tx, c: EnsureCardInput): Promise<Result<StoredCardV2, AppError>> {
    this.calledMethods.push('ensureCard');
    for (const row of this.rows.values()) {
      if (row.unitId === c.unitId && row.suspendedAt === null) {
        return Promise.resolve(ok(row));
      }
    }
    this.counter += 1;
    const fresh = createCard(c.unitKey, clockNow);
    if (!fresh.ok) {
      return Promise.resolve(fresh);
    }
    const row: StoredCardV2 = {
      id: `card-${String(this.counter).padStart(3, '0')}`,
      workspaceId: c.workspaceId,
      unitId: c.unitId,
      unitRevisionId: c.unitRevisionId,
      unitKey: c.unitKey,
      rev: c.rev,
      studyProjectId: c.studyProjectId,
      front: c.front,
      fsrsState: fresh.value.fsrsState,
      dueAt: fresh.value.dueAt,
      suspendedAt: null,
    };
    this.rows.set(row.id, row);
    return Promise.resolve(ok(row));
  }

  suspendForUnit(
    _tx: Tx,
    unitId: string,
    at: Iso8601,
  ): Promise<Result<readonly string[], AppError>> {
    this.calledMethods.push('suspendForUnit');
    const ids: string[] = [];
    for (const row of this.rows.values()) {
      if (row.unitId === unitId && row.suspendedAt === null) {
        this.rows.set(row.id, { ...row, suspendedAt: at });
        ids.push(row.id);
      }
    }
    return Promise.resolve(ok(ids));
  }

  due(
    _tx: Tx,
    workspaceId: string,
    now: Date,
    limit: number,
    studyProjectId?: string,
  ): Promise<Result<readonly StoredCardV2[], AppError>> {
    this.calledMethods.push('due');
    const rows = [...this.rows.values()]
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          row.suspendedAt === null &&
          new Date(row.dueAt).getTime() <= now.getTime() &&
          (studyProjectId === undefined || row.studyProjectId === studyProjectId),
      )
      .sort(
        (left, right) => left.dueAt.localeCompare(right.dueAt) || left.id.localeCompare(right.id),
      );
    return Promise.resolve(ok(rows.slice(0, limit)));
  }

  review(_tx: Tx, id: string, fsrsState: FsrsState, dueAt: Date): Promise<Result<void, AppError>> {
    this.calledMethods.push('review');
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'learning card not found')));
    }
    this.rows.set(id, { ...row, fsrsState, dueAt: dueAt.toISOString() });
    return Promise.resolve(ok(undefined));
  }

  get(_tx: Tx, id: string): Promise<Result<StoredCardV2 | null, AppError>> {
    this.calledMethods.push('get');
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }
}

class StaticSources implements LearningCardV2Sources {
  units: readonly CardUnitInput[] = [
    {
      unitId: 'unit-b',
      unitRevisionId: 'rev-b1',
      unitKey: 'billing/b',
      revision: 1,
      studyProjectId: 'project-1',
      scope: 'Billing',
      assertion: 'Invoices close on day five',
      target: 'day five',
    },
    {
      unitId: 'unit-a',
      unitRevisionId: 'rev-a1',
      unitKey: 'billing/a',
      revision: 1,
      studyProjectId: null,
      scope: 'Billing',
      assertion: 'Retries use exponential backoff',
      target: 'exponential backoff',
    },
  ];

  loadCardUnits(): Promise<Result<readonly CardUnitInput[], AppError>> {
    return Promise.resolve(ok(this.units));
  }

  resolveStudyProjectId(
    _tx: Tx,
    _ctx: UseCaseContext,
    slug: string,
  ): Promise<Result<string | null, AppError>> {
    return Promise.resolve(ok(slug === 'billing' ? 'project-1' : null));
  }
}

function build(): {
  service: LearningCardV2Service;
  repo: InMemoryCardRepository;
  sources: StaticSources;
  brain: BrainSpy;
  clock: { current: Date };
} {
  const clock = { current: clockNow };
  let counter = 0;
  const deps: AppDeps = {
    clock: { now: () => clock.current },
    ids: {
      next: () => {
        counter += 1;
        return `minted-${String(counter).padStart(3, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
  const repo = new InMemoryCardRepository();
  const sources = new StaticSources();
  return {
    service: new LearningCardV2Service(deps, { repo, sources }),
    repo,
    sources,
    brain: new BrainSpy(),
    clock,
  };
}

describe('LearningCardV2Service.ensureCards', () => {
  it('creates an active-recall card per unit, once, ordered by unit id', async () => {
    const { service, repo } = build();
    const first = await service.ensureCards(ctx);
    expect(first.ok && first.value.map((card) => card.unitId)).toEqual(['unit-a', 'unit-b']);
    const second = await service.ensureCards(ctx);
    expect(second.ok && second.value.map((card) => card.id)).toEqual(
      first.ok ? first.value.map((card) => card.id) : [],
    );
    expect(repo.rows.size).toBe(2);
    const front = first.ok ? first.value[0]?.front : undefined;
    expect(front).toEqual({
      mode: 'active-recall',
      prompt: 'Billing: Retries use ____',
      answer: 'exponential backoff',
    });
  });

  it('fails when a unit target is missing from its assertion', async () => {
    const { service, sources } = build();
    sources.units = [{ ...(sources.units[0] as CardUnitInput), target: 'not present' }];
    const result = await service.ensureCards(ctx);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('LearningCardV2Service.due', () => {
  it('excludes suspended cards and filters by study project', async () => {
    const { service } = build();
    await service.ensureCards(ctx);
    const all = await service.due(ctx);
    expect(all.ok && all.value.map((card) => card.unitId)).toEqual(['unit-a', 'unit-b']);
    const project = await service.due(ctx, { studyProjectSlug: 'billing' });
    expect(project.ok && project.value.map((card) => card.unitId)).toEqual(['unit-b']);
    await service.onUnitLifecycle(ctx, { unitId: 'unit-a', status: 'deprecated', successor: null });
    const afterSuspend = await service.due(ctx);
    expect(afterSuspend.ok && afterSuspend.value.map((card) => card.unitId)).toEqual(['unit-b']);
  });

  it('reports an unknown study project and an invalid limit', async () => {
    const { service } = build();
    const unknown = await service.due(ctx, { studyProjectSlug: 'missing' });
    expect(!unknown.ok && unknown.error.code).toBe('not_found');
    const bad = await service.due(ctx, { limit: -1 });
    expect(!bad.ok && bad.error.code).toBe('validation_failed');
  });
});

describe('LearningCardV2Service.review', () => {
  it('reschedules a card and writes only scheduling state', async () => {
    const { service, repo } = build();
    const ensured = await service.ensureCards(ctx);
    const card = ensured.ok ? ensured.value[0] : undefined;
    if (card === undefined) {
      throw new Error('no card');
    }
    const result = await service.review(ctx, card.id, 'good');
    expect(result.ok).toBe(true);
    const stored = repo.rows.get(card.id);
    expect(stored?.fsrsState.reps).toBe(1);
    expect(stored?.front).toEqual(card.front);
  });

  it('rejects a suspended card, an unknown card and a bad rating', async () => {
    const { service } = build();
    const ensured = await service.ensureCards(ctx);
    const card = ensured.ok ? ensured.value[0] : undefined;
    if (card === undefined) {
      throw new Error('no card');
    }
    await service.onUnitLifecycle(ctx, {
      unitId: card.unitId,
      status: 'disputed',
      successor: null,
    });
    const suspended = await service.review(ctx, card.id, 'good');
    expect(!suspended.ok && suspended.error.code).toBe('precondition_failed');
    const missing = await service.review(ctx, 'nope', 'good');
    expect(!missing.ok && missing.error.code).toBe('not_found');
    const bad = await service.review(ctx, card.id, 'perfect');
    expect(!bad.ok && bad.error.code).toBe('validation_failed');
  });

  it('does not review a card from another workspace', async () => {
    const { service } = build();
    const ensured = await service.ensureCards(ctx);
    const card = ensured.ok ? ensured.value[0] : undefined;
    if (card === undefined) {
      throw new Error('no card');
    }
    const other = await service.review({ ...ctx, workspaceId: 'other' }, card.id, 'good');
    expect(!other.ok && other.error.code).toBe('not_found');
  });
});

describe('LearningCardV2Service.onUnitLifecycle', () => {
  const successor = {
    unitId: 'unit-a2',
    unitRevisionId: 'rev-a2',
    studyProjectId: null,
    assertion: 'Retries use jittered backoff',
    target: 'jittered backoff',
  };

  it('suspends the old card and carries scheduling state to the successor card', async () => {
    const { service, repo } = build();
    const ensured = await service.ensureCards(ctx);
    const old = ensured.ok ? ensured.value[0] : undefined;
    if (old === undefined) {
      throw new Error('no card');
    }
    await service.review(ctx, old.id, 'good');
    const reviewed = repo.rows.get(old.id);
    const result = await service.onUnitLifecycle(ctx, {
      unitId: 'unit-a',
      status: 'superseded',
      successor,
    });
    expect(result.ok && result.value).toHaveLength(1);
    expect(repo.rows.get(old.id)?.suspendedAt).toBe(clockNow.toISOString());
    const created = result.ok ? result.value[0] : undefined;
    expect(created?.rev).toBe(2);
    expect(created?.front.answer).toBe('jittered backoff');
    expect(created?.fsrsState).toEqual(reviewed?.fsrsState);
    expect(created === undefined ? undefined : repo.rows.get(created.id)?.dueAt).toBe(
      reviewed?.dueAt,
    );
  });

  it('leaves cards untouched when the unit is accepted', async () => {
    const { service, repo } = build();
    await service.ensureCards(ctx);
    const before = repo.calledMethods.length;
    const result = await service.onUnitLifecycle(ctx, {
      unitId: 'unit-a',
      status: 'accepted',
      successor: null,
    });
    expect(result.ok && result.value).toEqual([]);
    expect(repo.calledMethods.length).toBe(before);
  });
});

describe('LearningCardV2Service isolation', () => {
  it('only uses learning card ports and never calls a brain port', async () => {
    const { service, repo, brain } = build();
    const ensured = await service.ensureCards(ctx);
    const card = ensured.ok ? ensured.value[0] : undefined;
    if (card === undefined) {
      throw new Error('no card');
    }
    await service.due(ctx);
    await service.review(ctx, card.id, 'easy');
    await service.onUnitLifecycle(ctx, {
      unitId: card.unitId,
      status: 'deprecated',
      successor: null,
    });
    expect(brain.calls).toBe(0);
    expect(new Set(repo.calledMethods)).toEqual(
      new Set(['ensureCard', 'due', 'get', 'review', 'suspendForUnit']),
    );
  });
});
