// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import type { WorkItemPorts } from './ports/work-items';
import {
  FakeTicketReader,
  FakePrLookup,
  FakeReadinessCheck,
  FakeSnapshotClassifier,
  FakeTicketLinkLookup,
  InMemoryTicketSourceSnapshotRepository,
  InMemoryWorkItemRepository,
} from './testing/work-fakes';
import { WorkItemService, type QueueEntry } from './work-items';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function buildDeps(events: RecordingEventSink): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildPorts(overrides: Partial<WorkItemPorts> = {}): WorkItemPorts {
  return {
    workItems: new InMemoryWorkItemRepository(),
    ticketSnapshots: new InMemoryTicketSourceSnapshotRepository(),
    ticketLinks: new FakeTicketLinkLookup(),
    readiness: new FakeReadinessCheck(),
    classifier: new FakeSnapshotClassifier(),
    prLookup: new FakePrLookup(),
    tickets: new FakeTicketReader(),
    ...overrides,
  };
}

describe('WorkItemService create', () => {
  it('create makes a local Inbox item with origin local and emits work.created', async () => {
    const events = new RecordingEventSink();
    const service = new WorkItemService(buildDeps(events), buildPorts());
    const created = await service.create(ctx, {
      title: 'Local task',
      profileKey: 'demo-team',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.origin).toBe('local');
    expect(created.value.status).toBe('inbox');
    expect(events.events).toHaveLength(1);
    expect(events.events[0]?.type).toBe('work.created');
  });
});

describe('WorkItemService queue', () => {
  it('queue blocks implementation runs at review capacity 3 but still allows intakes', async () => {
    const events = new RecordingEventSink();
    const workItems = new InMemoryWorkItemRepository();
    const prLookup = new FakePrLookup();
    prLookup.setAwaitingReview(3);
    const service = new WorkItemService(buildDeps(events), buildPorts({ workItems, prLookup }));
    await service.create(ctx, { title: 'Queued', profileKey: 'demo-team' });
    const queue = await service.queue(ctx);
    expect(queue.ok).toBe(true);
    if (!queue.ok) {
      return;
    }
    expect(queue.value).toHaveLength(1);
    const entry = queue.value[0];
    expect(entry?.canStartImplementation.allowed).toBe(false);
    if (entry !== undefined && !entry.canStartImplementation.allowed) {
      expect(entry.canStartImplementation.reason).toBe('review_capacity');
    }
    expect(entry?.canStartIntake.allowed).toBe(true);
  });
});

describe('WorkItemService queue admission', () => {
  async function queueWith(
    options: {
      awaitingReview?: number;
      runningImplementationRuns?: number;
      runningOnRepo?: { repo: string; count: number };
      settings?: StaticSettings;
    },
    titles: readonly { title: string; repo?: string; priority?: string }[],
  ): Promise<readonly QueueEntry[]> {
    const events = new RecordingEventSink();
    const workItems = new InMemoryWorkItemRepository();
    const prLookup = new FakePrLookup();
    prLookup.setAwaitingReview(options.awaitingReview ?? 0);
    workItems.setRunningImplementationRuns(options.runningImplementationRuns ?? 0);
    if (options.runningOnRepo !== undefined) {
      workItems.setRunningRunsOnRepo(options.runningOnRepo.repo, options.runningOnRepo.count);
    }
    const deps = { ...buildDeps(events), settings: options.settings ?? new StaticSettings() };
    const service = new WorkItemService(deps, buildPorts({ workItems, prLookup }));
    for (const entry of titles) {
      const created = await service.create(ctx, {
        title: entry.title,
        profileKey: 'demo-team',
        repo: entry.repo ?? null,
        priority: entry.priority ?? null,
      });
      expect(created.ok).toBe(true);
    }
    const queue = await service.queue(ctx);
    expect(queue.ok).toBe(true);
    return queue.ok ? queue.value : [];
  }

  it('review capacity of 2 allows an implementation run and 3 blocks it', async () => {
    const two = await queueWith({ awaitingReview: 2 }, [{ title: 'A' }]);
    expect(two[0]?.canStartImplementation.allowed).toBe(true);
    const three = await queueWith({ awaitingReview: 3 }, [{ title: 'A' }]);
    expect(three[0]?.canStartImplementation.allowed).toBe(false);
  });

  it('a lowered review capacity setting blocks implementation runs sooner while intakes stay allowed', async () => {
    const entries = await queueWith(
      { awaitingReview: 1, settings: new StaticSettings({ 'runs.reviewCapacityLimit': 1 }) },
      [{ title: 'A' }],
    );
    const entry = entries[0];
    expect(entry?.canStartImplementation).toEqual({ allowed: false, reason: 'review_capacity' });
    expect(entry?.canStartIntake.allowed).toBe(true);
  });

  it('the global concurrency limit denies both implementation runs and intakes', async () => {
    const entries = await queueWith(
      {
        runningImplementationRuns: 4,
        settings: new StaticSettings({ 'runs.maxConcurrent': 4 }),
      },
      [{ title: 'A' }],
    );
    const entry = entries[0];
    expect(entry?.canStartImplementation).toEqual({ allowed: false, reason: 'global_concurrency' });
    expect(entry?.canStartIntake).toEqual({ allowed: false, reason: 'global_concurrency' });
  });

  it('the per-repo concurrency limit denies only items on the busy repo', async () => {
    const entries = await queueWith(
      {
        runningOnRepo: { repo: 'org/busy', count: 2 },
        settings: new StaticSettings({ 'runs.maxConcurrentPerRepo': 2 }),
      },
      [
        { title: 'Busy', repo: 'org/busy', priority: '1' },
        { title: 'Idle', repo: 'org/idle', priority: '2' },
      ],
    );
    expect(entries[0]?.item.title).toBe('Busy');
    expect(entries[0]?.canStartImplementation).toEqual({
      allowed: false,
      reason: 'repo_concurrency',
    });
    expect(entries[1]?.item.title).toBe('Idle');
    expect(entries[1]?.canStartImplementation.allowed).toBe(true);
  });

  it('queue entries follow priority order with unprioritised items last', async () => {
    const entries = await queueWith({}, [
      { title: 'None' },
      { title: 'Low', priority: '2-low' },
      { title: 'High', priority: '1-high' },
    ]);
    expect(entries.map((entry) => entry.item.title)).toEqual(['High', 'Low', 'None']);
  });
});

describe('WorkItemService transition', () => {
  it('an illegal transition returns conflict and a legal one emits work.state_changed', async () => {
    const events = new RecordingEventSink();
    const service = new WorkItemService(buildDeps(events), buildPorts());
    const created = await service.create(ctx, { title: 'Lifecycle', profileKey: 'demo-team' });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const illegal = await service.transition(ctx, created.value.id, { kind: 'advance_to_running' });
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) {
      expect(illegal.error.code).toBe('conflict');
    }
    const legal = await service.transition(ctx, created.value.id, { kind: 'implement' });
    expect(legal.ok).toBe(true);
    if (legal.ok) {
      expect(legal.value.status).toBe('intake');
    }
    const stateEvents = events.events.filter((event) => event.type === 'work.state_changed');
    expect(stateEvents).toHaveLength(1);
  });
});
