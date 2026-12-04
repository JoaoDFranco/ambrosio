// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import type { Clock } from '@ambrosio/kernel';
import {
  AllowAllApprovalGate,
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { PrSnapshot } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { PrGraphService } from './pr-graph';
import { PrSyncService } from './pr-sync';
import { BLOCKER_COMMENT_MARKER } from './ports/github';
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

class MutableClock implements Clock {
  private current: Date;

  constructor(current: Date) {
    this.current = current;
  }

  now(): Date {
    return this.current;
  }
}

function buildDeps(clock: MutableClock, toggles: StaticToggles = new StaticToggles()): AppDeps {
  return {
    clock,
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

function buildGraphService(deps: AppDeps, github: FakeGitHubPort, prs: InMemoryPrRepository) {
  const sync = new PrSyncService(deps, { github, prs });
  return new PrGraphService(deps, {
    github,
    prs,
    approvals: new AllowAllApprovalGate(deps.clock),
    sync,
  });
}

describe('PrGraphService dependencies', () => {
  it('addDependency rejects a cycle with validation_failed and accepts a cross-repository human edge', async () => {
    const deps = buildDeps(new MutableClock(new Date('2026-03-01T12:00:00.000Z')));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      await prs.track(tx, {
        repo: REPO_A,
        number: 1,
        reason: 'manual',
        syncedAt: deps.clock.now(),
        nextPollAt: deps.clock.now(),
      });
      await prs.track(tx, {
        repo: REPO_B,
        number: 2,
        reason: 'manual',
        syncedAt: deps.clock.now(),
        nextPollAt: deps.clock.now(),
      });
    });
    const cross = await graph.addDependency(ctx, {
      fromPr: `${REPO_A}#1`,
      toPr: `${REPO_B}#2`,
      kind: 'merge_after',
    });
    expect(cross.ok).toBe(true);
    const cycle = await graph.addDependency(ctx, {
      fromPr: `${REPO_B}#2`,
      toPr: `${REPO_A}#1`,
      kind: 'merge_after',
    });
    expect(cycle.ok).toBe(false);
    if (cycle.ok) {
      return;
    }
    expect(cycle.error.code).toBe('validation_failed');
  });

  it('addDependency starts tracking an untracked target PR with reason manual in the same transaction', async () => {
    const deps = buildDeps(new MutableClock(new Date('2026-03-01T12:00:00.000Z')));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      await prs.track(tx, {
        repo: REPO_A,
        number: 1,
        reason: 'manual',
        syncedAt: deps.clock.now(),
        nextPollAt: deps.clock.now(),
      });
    });
    const added = await graph.addDependency(ctx, {
      fromPr: `${REPO_A}#1`,
      toPr: `${REPO_B}#99`,
      kind: 'merge_after',
    });
    expect(added.ok).toBe(true);
    const target = await deps.uow.read((tx) => prs.findByRepoNumber(tx, REPO_B, 99));
    expect(target?.trackReason).toBe('manual');
    expect(target?.isTracked).toBe(true);
  });

  it('mergeWarnings lists the unsatisfied deploy_after edge with environment prod', async () => {
    const deps = buildDeps(new MutableClock(new Date('2026-03-01T12:00:00.000Z')));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      const row = await prs.track(tx, {
        repo: REPO_A,
        number: 10,
        reason: 'manual',
        syncedAt: deps.clock.now(),
        nextPollAt: deps.clock.now(),
      });
      await prs.insertDependency(tx, {
        fromPrId: row.id,
        toPrId: null,
        toRef: 'acme/platform#45',
        gate: null,
        kind: 'deploy_after',
        environment: 'prod',
        source: 'human',
        status: 'open',
      });
      await prs.persistSync(tx, {
        prId: row.id,
        snapshot: baseSnapshot(),
        headSha: 'a'.repeat(40),
        baseRef: 'main',
        headRef: 'feat/x',
        mergedAt: null,
        closedAt: null,
        body: '',
        etag: 'e',
        syncedAt: deps.clock.now(),
        nextPollAt: deps.clock.now(),
        isTracked: true,
        ciState: 'passing',
        unresolvedThreads: 0,
        reviews: [],
        threads: [],
        checks: [],
        events: [],
        dependencies: prs.allDependencies(),
      });
    });
    const warnings = await graph.mergeWarnings(ctx, '1');
    expect(warnings.ok).toBe(true);
    if (!warnings.ok) {
      return;
    }
    expect(warnings.value[0]?.edge.environment).toBe('prod');
    expect(warnings.value[0]?.edge.kind).toBe('deploy_after');
  });
});

describe('PrGraphService blocker comments', () => {
  it('postBlockerComment without approvalId returns approval_required and FakeGitHubPort records no write; with prsync.commentBlockers off it returns toggle_off', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new StaticToggles({ 'prsync.commentBlockers': 'on' }));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      const row = await prs.track(tx, {
        repo: REPO_A,
        number: 10,
        reason: 'manual',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
      });
      await prs.persistSync(tx, {
        prId: row.id,
        snapshot: baseSnapshot(),
        headSha: 'a'.repeat(40),
        baseRef: 'main',
        headRef: 'feat/x',
        mergedAt: null,
        closedAt: null,
        body: '',
        etag: 'e',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
        isTracked: true,
        ciState: 'passing',
        unresolvedThreads: 0,
        reviews: [],
        threads: [],
        checks: [],
        events: [],
        dependencies: [],
      });
    });
    const preview = await graph.previewBlockerComment(ctx, '1');
    expect(preview.ok).toBe(true);
    if (!preview.ok) {
      return;
    }
    const missing = await graph.postBlockerComment(ctx, {
      prId: '1',
      payloadHash: preview.value.payloadHash,
      approvalId: undefined,
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('approval_required');
    expect(github.calls.filter((entry) => entry.method === 'postIssueComment')).toHaveLength(0);

    const offGraph = buildGraphService(
      buildDeps(clock, new StaticToggles({ 'prsync.commentBlockers': 'off' })),
      github,
      prs,
    );
    const off = await offGraph.postBlockerComment(ctx, {
      prId: '1',
      payloadHash: preview.value.payloadHash,
      approvalId: '00000000-0000-4000-8000-000000000099',
    });
    expect(off.ok).toBe(false);
    if (off.ok) {
      return;
    }
    expect(off.error.code).toBe('toggle_off');
  });

  it('retry after an unknown outcome finds the marker comment and does not post twice', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new StaticToggles({ 'prsync.commentBlockers': 'on' }));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      const row = await prs.track(tx, {
        repo: REPO_A,
        number: 10,
        reason: 'manual',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
      });
      await prs.persistSync(tx, {
        prId: row.id,
        snapshot: baseSnapshot(),
        headSha: 'a'.repeat(40),
        baseRef: 'main',
        headRef: 'feat/x',
        mergedAt: null,
        closedAt: null,
        body: '',
        etag: 'e',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
        isTracked: true,
        ciState: 'passing',
        unresolvedThreads: 0,
        reviews: [],
        threads: [],
        checks: [],
        events: [],
        dependencies: [],
      });
    });
    const preview = await graph.previewBlockerComment(ctx, '1');
    expect(preview.ok).toBe(true);
    if (!preview.ok) {
      return;
    }
    github.setPostIssueCommentOutcome({
      ok: false,
      error: { code: 'timeout', message: 'timed out' },
    });
    const first = await graph.postBlockerComment(ctx, {
      prId: '1',
      payloadHash: preview.value.payloadHash,
      approvalId: '00000000-0000-4000-8000-000000000010',
    });
    expect(first.ok).toBe(false);
    if (first.ok) {
      return;
    }
    expect(first.error.code).toBe('unknown_outcome');
    expect(prs.blockerCommentUnknowns()).toHaveLength(1);
    expect(prs.blockerCommentUnknowns()[0]?.payloadHash).toBe(preview.value.payloadHash);
    github.seedComment({ repo: REPO_A, number: 10 }, BLOCKER_COMMENT_MARKER, {
      id: 99,
      body: preview.value.body,
    });
    github.setPostIssueCommentOutcome(undefined);
    const second = await graph.postBlockerComment(ctx, {
      prId: '1',
      payloadHash: preview.value.payloadHash,
      approvalId: '00000000-0000-4000-8000-000000000011',
    });
    expect(second.ok).toBe(true);
    expect(github.calls.filter((entry) => entry.method === 'postIssueComment')).toHaveLength(1);
  });

  it('postBlockerComment returns marker lookup errors without posting', async () => {
    const clock = new MutableClock(new Date('2026-03-01T12:00:00.000Z'));
    const deps = buildDeps(clock, new StaticToggles({ 'prsync.commentBlockers': 'on' }));
    const github = new FakeGitHubPort();
    const prs = new InMemoryPrRepository();
    const graph = buildGraphService(deps, github, prs);
    await deps.uow.run(async (tx) => {
      const row = await prs.track(tx, {
        repo: REPO_A,
        number: 10,
        reason: 'manual',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
      });
      await prs.persistSync(tx, {
        prId: row.id,
        snapshot: baseSnapshot(),
        headSha: 'a'.repeat(40),
        baseRef: 'main',
        headRef: 'feat/x',
        mergedAt: null,
        closedAt: null,
        body: '',
        etag: 'e',
        syncedAt: clock.now(),
        nextPollAt: clock.now(),
        isTracked: true,
        ciState: 'passing',
        unresolvedThreads: 0,
        reviews: [],
        threads: [],
        checks: [],
        events: [],
        dependencies: [],
      });
    });
    const preview = await graph.previewBlockerComment(ctx, '1');
    expect(preview.ok).toBe(true);
    if (!preview.ok) {
      return;
    }
    github.setFindIssueCommentByMarkerOutcome({
      ok: false,
      error: { code: 'rate_limited', message: 'limited' },
    });
    const result = await graph.postBlockerComment(ctx, {
      prId: '1',
      payloadHash: preview.value.payloadHash,
      approvalId: '00000000-0000-4000-8000-000000000010',
    });
    expect(result.ok).toBe(false);
    expect(github.calls.filter((entry) => entry.method === 'postIssueComment')).toHaveLength(0);
  });
});
