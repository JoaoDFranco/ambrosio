// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { Clock } from '@ambrosio/kernel';
import type { PrSnapshot } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { PrSyncService } from './pr-sync';
import type { GithubPrSnapshotData } from './ports/github';
import { SYNC_BACKOFF_SECONDS } from './ports/github';
import { FakeGitHubPort, InMemoryPrRepository } from './testing/github-fakes';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const REPO_A = 'acme/app';
const REPO_B = 'acme/platform';

function baseSnapshot(overrides: Partial<PrSnapshot['pr']> = {}): PrSnapshot {
  return {
    pr: {
      repo: REPO_A,
      number: 10,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      ci: { state: 'passing', failing: [] },
      unresolvedThreads: 0,
      ticketKeys: [],
      workItemExternalKey: null,
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
      ...overrides,
    },
    dependencies: [],
    blockedBy: [],
  };
}

function githubData(
  snapshot: PrSnapshot,
  overrides: Partial<GithubPrSnapshotData> = {},
): GithubPrSnapshotData {
  return {
    snapshot,
    headSha: 'a'.repeat(40),
    baseRef: 'main',
    headRef: 'feat/test',
    mergedAt: null,
    closedAt: null,
    body: '',
    etag: 'etag-1',
    reviews: [],
    threads: [],
    checks: [],
    labels: [],
    deploymentSignals: [],
    ...overrides,
  };
}

class MutableClock implements Clock {
  private current: Date;

  constructor(current: Date) {
    this.current = current;
  }

  now(): Date {
    return this.current;
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

function buildDeps(
  clock: MutableClock,
  events: RecordingEventSink,
  toggles: StaticToggles = new StaticToggles(),
): AppDeps {
  return {
    clock,
    ids: {
      next: () => {
        return '00000000-0000-4000-8000-000000000001';
      },
    },
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

describe('PrSyncService first sync', () => {
  it('stores the snapshot with fetchedAt from the clock and emits pr.detected in the same transaction', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, events);
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    const tracked = await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    expect(tracked.ok).toBe(true);
    if (!tracked.ok) {
      return;
    }
    github.seedSnapshot({ repo: REPO_A, number: 10 }, githubData(baseSnapshot(), { etag: 'v1' }));
    const result = await sync.syncPr(ctx, tracked.value.id);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.syncedAt).toEqual(clock.now());
    expect(events.events.some((entry) => entry.type === 'pr.detected')).toBe(true);
    expect(deps.uow).toBeInstanceOf(InMemoryUnitOfWork);
    expect((deps.uow as InMemoryUnitOfWork).commits).toBeGreaterThan(0);
  });
});

describe('PrSyncService work item and authorship fields', () => {
  async function syncWith(
    reason: 'agent' | 'manual',
    ticketKeys: string[],
  ): Promise<PrSnapshot['pr'] | null> {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(buildDeps(clock, events), { github, prs });
    const tracked = await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason });
    if (!tracked.ok) {
      return null;
    }
    const base = baseSnapshot();
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData({ ...base, pr: { ...base.pr, ticketKeys } }),
    );
    const synced = await sync.syncPr(ctx, tracked.value.id);
    return synced.ok ? (synced.value.snapshot?.pr ?? null) : null;
  }

  it('marks a pull request tracked for the agent as agent-authored and links its first key', async () => {
    const pr = await syncWith('agent', ['DEMO-7', 'DEMO-8']);
    expect(pr?.authoredByAgent).toBe(true);
    expect(pr?.workItemExternalKey).toBe('DEMO-7');
  });

  it('leaves a manually tracked pull request without an agent flag or a key', async () => {
    const pr = await syncWith('manual', []);
    expect(pr?.authoredByAgent).toBe(false);
    expect(pr?.workItemExternalKey).toBeNull();
  });
});

describe('PrSyncService ETag handling', () => {
  it('not-modified ETag response updates synced_at only and emits no events', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, events);
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    const data = githubData(baseSnapshot(), { etag: 'same' });
    github.seedSnapshot({ repo: REPO_A, number: 10 }, data);
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    const eventsAfterFirst = events.events.length;
    await deps.uow.run(async (tx) => {
      await prs.updatePollOnly(tx, '1', {
        syncedAt: new Date('2026-01-01T00:00:00.000Z'),
        nextPollAt: new Date('2026-01-01T00:01:00.000Z'),
        etag: 'same',
      });
    });
    clock.advanceMs(120_000);
    const polled = await sync.pollDue(ctx);
    expect(polled.ok).toBe(true);
    if (!polled.ok) {
      return;
    }
    expect(events.events.length).toBe(eventsAfterFirst);
    const row = prs.allPrs()[0];
    expect(row?.syncedAt).toEqual(clock.now());
    expect(row?.nextPollAt).not.toEqual(new Date('2026-01-01T00:01:00.000Z'));
    const batchCalls = github.calls.filter((entry) => entry.method === 'fetchSnapshotBatch');
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]?.args[1]).toEqual([{ number: 10, etag: 'same' }]);
  });
});

describe('PrSyncService dependency markers', () => {
  it('Depends-On marker creates a body_marker merge_after edge and emits pr.dependency_changed; removing the marker dismisses the edge', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, events);
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    const body = 'Depends-On: acme/platform#45';
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), { body, etag: 'e1' }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    expect(
      prs
        .allDependencies()
        .some(
          (dep) =>
            dep.kind === 'merge_after' && dep.source === 'body_marker' && dep.status === 'open',
        ),
    ).toBe(true);
    expect(events.events.some((entry) => entry.type === 'pr.dependency_changed')).toBe(true);
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), { body: 'no markers', etag: 'e2' }),
    );
    await sync.syncPr(ctx, '1');
    expect(prs.allDependencies().find((dep) => dep.source === 'body_marker')?.status).toBe(
      'dismissed',
    );
  });
});

describe('PrSyncService toggles and failures', () => {
  it('prsync.enabled off returns toggle_off with zero GitHub calls, and rate_limited on one repo still syncs the other repo', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const offToggles = new StaticToggles({ 'prsync.enabled': 'off' });
    const depsOff = buildDeps(clock, events, offToggles);
    const githubOff = new FakeGitHubPort();
    const syncOff = new PrSyncService(depsOff, {
      github: githubOff,
      prs: new InMemoryPrRepository(),
    });
    const off = await syncOff.pollDue(ctx);
    expect(off.ok).toBe(false);
    if (off.ok) {
      return;
    }
    expect(off.error.code).toBe('toggle_off');
    expect(githubOff.calls).toHaveLength(0);

    const deps = buildDeps(clock, events);
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot({ repo: REPO_A, number: 10 }, githubData(baseSnapshot(), { etag: 'a1' }));
    github.seedSnapshot(
      { repo: REPO_B, number: 20 },
      githubData(baseSnapshot({ repo: REPO_B, number: 20 }), { etag: 'b1' }),
    );
    github.injectFailure(REPO_A, 'rate_limited');
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.trackPr(ctx, { repo: REPO_B, number: 20, reason: 'manual' });
    await deps.uow.run(async (tx) => {
      await prs.updatePollOnly(tx, '1', {
        syncedAt: clock.now(),
        nextPollAt: new Date(clock.now().getTime() - 1000),
      });
      await prs.updatePollOnly(tx, '2', {
        syncedAt: clock.now(),
        nextPollAt: new Date(clock.now().getTime() - 1000),
      });
    });
    const polled = await sync.pollDue(ctx);
    expect(polled.ok).toBe(true);
    if (!polled.ok) {
      return;
    }
    expect(polled.value.synced).toBe(1);
    expect(polled.value.failures).toHaveLength(1);
    expect(polled.value.failures[0]?.repo).toBe(REPO_A);
    expect(polled.value.failures[0]?.error.code).toBe('rate_limited');
    const rateLimitedRow = prs.allPrs().find((row) => row.repo === REPO_A);
    expect(rateLimitedRow?.nextPollAt?.getTime()).toBe(
      clock.now().getTime() + SYNC_BACKOFF_SECONDS * 1000,
    );
    const goodRow = prs.allPrs().find((row) => row.repo === REPO_B);
    expect(goodRow?.etag).toBe('b1');
  });
});

describe('PrSyncService threads and merge satisfaction', () => {
  it('thread snapshots persist and unresolved count matches', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        etag: 't1',
        threads: [
          {
            threadId: 't-1',
            path: 'src/a.ts',
            line: 1,
            resolved: false,
            outdated: false,
            comments: [],
          },
          {
            threadId: 't-2',
            path: 'src/b.ts',
            line: 2,
            resolved: true,
            outdated: false,
            comments: [],
          },
        ],
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    expect(prs.threadRowsFor('1')).toHaveLength(2);
    expect((await sync.syncPr(ctx, '1')).ok).toBe(true);
    const row = prs.allPrs()[0];
    expect(row?.unresolvedThreads).toBe(1);
  });

  it('merge_after edge becomes satisfied when upstream merges and warnings clear', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_B, number: 45 },
      githubData(baseSnapshot({ repo: REPO_B, number: 45 }), { etag: 'up1' }),
    );
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        body: 'Depends-On: acme/platform#45',
        etag: 'down1',
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_B, number: 45, reason: 'manual' });
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    await sync.syncPr(ctx, '2');
    github.seedSnapshot(
      { repo: REPO_B, number: 45 },
      githubData(baseSnapshot({ repo: REPO_B, number: 45, state: 'MERGED' }), {
        etag: 'up2',
        mergedAt: '2026-03-01T13:00:00.000Z',
      }),
    );
    await sync.syncPr(ctx, '1');
    await sync.syncPr(ctx, '2');
    const edge = prs.allDependencies().find((dep) => dep.kind === 'merge_after');
    expect(edge?.status).toBe('satisfied');
  });
});

describe('PrSyncService validation and merged follow-up', () => {
  it('invalid snapshot for one PR returns schema_mismatch while other PRs sync', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData({ pr: { bad: true } } as unknown as PrSnapshot, { etag: 'bad' }),
    );
    github.seedSnapshot(
      { repo: REPO_B, number: 20 },
      githubData(baseSnapshot({ repo: REPO_B, number: 20 }), { etag: 'good' }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.trackPr(ctx, { repo: REPO_B, number: 20, reason: 'manual' });
    await deps.uow.run(async (tx) => {
      await prs.updatePollOnly(tx, '1', {
        syncedAt: clock.now(),
        nextPollAt: new Date(clock.now().getTime() - 1000),
      });
      await prs.updatePollOnly(tx, '2', {
        syncedAt: clock.now(),
        nextPollAt: new Date(clock.now().getTime() - 1000),
      });
    });
    const polled = await sync.pollDue(ctx);
    expect(polled.ok).toBe(true);
    if (!polled.ok) {
      return;
    }
    expect(polled.value.synced).toBe(1);
    expect(polled.value.failures.some((entry) => entry.error.code === 'schema_mismatch')).toBe(
      true,
    );
    const bad = await sync.syncPr(ctx, '1');
    expect(bad.ok).toBe(false);
    if (bad.ok) {
      return;
    }
    expect(bad.error.code).toBe('schema_mismatch');
  });

  it('marker edges on two PRs keep distinct dependency ids', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        body: 'Depends-On: acme/platform#45',
        etag: 'a1',
      }),
    );
    github.seedSnapshot(
      { repo: REPO_B, number: 20 },
      githubData(baseSnapshot({ repo: REPO_B, number: 20 }), {
        body: 'Depends-On: acme/app#10',
        etag: 'b1',
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.trackPr(ctx, { repo: REPO_B, number: 20, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    await sync.syncPr(ctx, '2');
    const markerDeps = prs.allDependencies().filter((dep) => dep.source === 'body_marker');
    expect(markerDeps).toHaveLength(2);
    expect(markerDeps[0]?.id).not.toBe(markerDeps[1]?.id);
  });

  it('deploy_after stays open when deployment evidence is inferred', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        body: 'Deploy-After: acme/platform#45 (prod)',
        etag: 'd1',
        deploymentSignals: [
          {
            ref: 'acme/platform#45',
            environment: 'prod',
            deployed: true,
            inferred: true,
          },
        ],
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    const edge = prs.allDependencies().find((dep) => dep.kind === 'deploy_after');
    expect(edge?.status).toBe('open');
  });

  it('merged PR polls daily through postMergeDays then becomes untracked', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink(), new StaticToggles());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot({ state: 'MERGED' }), {
        etag: 'm1',
        mergedAt: '2026-03-01T12:00:00.000Z',
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    expect(prs.allPrs()[0]?.isTracked).toBe(true);
    clock.advanceMs(8 * 24 * 60 * 60 * 1000);
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot({ state: 'MERGED' }), {
        etag: 'm2',
        mergedAt: '2026-03-01T12:00:00.000Z',
      }),
    );
    await sync.syncPr(ctx, '1');
    expect(prs.allPrs()[0]?.isTracked).toBe(false);
  });

  it('merged PR answering not-modified after postMergeDays becomes untracked', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot({ state: 'MERGED' }), {
        etag: 'm1',
        mergedAt: '2026-03-01T12:00:00.000Z',
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    expect(prs.allPrs()[0]?.isTracked).toBe(true);
    clock.advanceMs(8 * 24 * 60 * 60 * 1000);
    await deps.uow.run(async (tx) => {
      await prs.updatePollOnly(tx, '1', {
        nextPollAt: new Date(clock.now().getTime() - 1000),
      });
    });
    const polled = await sync.pollDue(ctx);
    expect(polled.ok).toBe(true);
    const batchCalls = github.calls.filter((entry) => entry.method === 'fetchSnapshotBatch');
    expect(batchCalls[0]?.args[1]).toEqual([{ number: 10, etag: 'm1' }]);
    const row = prs.allPrs()[0];
    expect(row?.isTracked).toBe(false);
    expect(row?.nextPollAt).toBeNull();
  });
});

describe('PrSyncService identical re-sync', () => {
  it('syncing the same snapshot twice with a marker edge and unresolved threads emits no new events', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, events);
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        body: 'Depends-On: acme/platform#45',
        etag: 'same',
        threads: [
          {
            threadId: 't-1',
            path: 'src/a.ts',
            line: 1,
            resolved: false,
            outdated: false,
            comments: [],
          },
        ],
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    const eventsAfterFirst = events.events.length;
    const prEventsAfterFirst = prs.eventsFor('1').length;
    expect(eventsAfterFirst).toBeGreaterThan(0);
    clock.advanceMs(60_000);
    const second = await sync.syncPr(ctx, '1');
    expect(second.ok).toBe(true);
    expect(events.events.length).toBe(eventsAfterFirst);
    expect(prs.eventsFor('1').length).toBe(prEventsAfterFirst);
  });
});

describe('PrSyncService stacked edges', () => {
  it('inferred stacked_on edge becomes satisfied, not dismissed, when the upstream PR merges', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new RecordingEventSink());
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const sync = new PrSyncService(deps, { github, prs });
    github.seedSnapshot(
      { repo: REPO_A, number: 11 },
      githubData(baseSnapshot({ number: 11 }), {
        etag: 'up1',
        baseRef: 'main',
        headRef: 'feat/base',
      }),
    );
    github.seedSnapshot(
      { repo: REPO_A, number: 10 },
      githubData(baseSnapshot(), {
        etag: 'down1',
        baseRef: 'feat/base',
        headRef: 'feat/top',
      }),
    );
    await sync.trackPr(ctx, { repo: REPO_A, number: 11, reason: 'manual' });
    await sync.trackPr(ctx, { repo: REPO_A, number: 10, reason: 'manual' });
    await sync.syncPr(ctx, '1');
    await sync.syncPr(ctx, '2');
    await sync.syncPr(ctx, '2');
    const stacked = (): ReturnType<InMemoryPrRepository['allDependencies']>[number] | undefined =>
      prs.allDependencies().find((dep) => dep.kind === 'stacked_on' && dep.source === 'inferred');
    expect(stacked()?.status).toBe('open');
    expect(stacked()?.toRef).toBe(`${REPO_A}#11`);

    github.seedSnapshot(
      { repo: REPO_A, number: 11 },
      githubData(baseSnapshot({ number: 11, state: 'MERGED' }), {
        etag: 'up2',
        baseRef: 'main',
        headRef: 'feat/base',
        mergedAt: '2026-03-01T13:00:00.000Z',
      }),
    );
    await sync.syncPr(ctx, '1');
    await sync.syncPr(ctx, '2');
    expect(stacked()?.status).toBe('satisfied');
  });
});
