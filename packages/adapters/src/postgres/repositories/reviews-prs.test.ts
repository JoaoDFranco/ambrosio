// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { PersistSyncInput, StoredPr } from '@ambrosio/app-reviews';
import type { PrSnapshot } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PR_GRAPH_LOCK_KEY, PgPrRepository, lockGraph } from './reviews-prs.js';
import { rolledBackAs } from './repository-db-test.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];
const REPO = 'example-org/example-repo';
const HEAD = 'a'.repeat(40);
const NOW = new Date('2030-03-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function snapshotFor(number: number, state: 'OPEN' | 'MERGED' = 'OPEN'): PrSnapshot {
  return {
    pr: {
      repo: REPO,
      number,
      state,
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      ci: { state: 'passing', failing: [] },
      unresolvedThreads: 2,
      ticketKeys: ['DEMO-1'],
      workItemExternalKey: 'DEMO-1',
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
    },
    dependencies: [],
    blockedBy: [],
  };
}

function syncInput(
  prId: string,
  number: number,
  overrides: Partial<PersistSyncInput> = {},
): PersistSyncInput {
  return {
    prId,
    snapshot: snapshotFor(number),
    headSha: HEAD,
    baseRef: 'main',
    headRef: `feature-${number}`,
    mergedAt: null,
    closedAt: null,
    body: 'body text',
    etag: 'etag-1',
    syncedAt: NOW,
    nextPollAt: new Date(NOW.getTime() + 60_000),
    isTracked: true,
    ciState: 'passing',
    unresolvedThreads: 2,
    reviews: [
      {
        githubReviewId: 11,
        state: 'COMMENTED',
        body: 'looks fine',
        commitId: HEAD,
        submittedAt: '2030-03-01T11:00:00.000Z',
      },
    ],
    threads: [
      {
        threadId: 'thread-1',
        path: 'src/a.ts',
        line: 4,
        resolved: false,
        outdated: false,
        comments: [{ body: 'hi' }],
      },
    ],
    checks: [
      {
        sha: HEAD,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        required: true,
        url: null,
      },
    ],
    events: [{ prId, kind: 'synced', payload: { head: HEAD }, at: NOW }],
    dependencies: [],
    ...overrides,
  };
}

async function count(tx: Tx, table: string, prId: string): Promise<number> {
  const result = await sql<{ n: string }>`
    SELECT count(*) AS n FROM ${sql.table(`public.${table}`)} WHERE ${sql.ref(table === 'pr_dependency' ? 'from_pr' : 'pr_id')} = ${prId}::bigint
  `.execute(txOf(tx));
  return Number(result.rows[0]?.n ?? 0);
}

describe('PgPrRepository without a database', () => {
  it('returns nothing for a pull request id that is not numeric', async () => {
    const repository = new PgPrRepository();
    expect(await repository.findById({ __brand: 'Tx' }, 'not-a-number')).toBeNull();
    expect(await repository.listDependenciesForPr({ __brand: 'Tx' }, 'x')).toEqual([]);
  });

  it('keeps the graph lock key stable', () => {
    expect(PR_GRAPH_LOCK_KEY).toBe(0x50524752);
  });
});

describe.skipIf(!databaseUrl)('PgPrRepository', () => {
  const repository = new PgPrRepository();

  it('tracks a pull request once and keeps its tracking reason', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const first = await repository.track(tx, {
        repo: REPO,
        number: 501,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: NOW,
      });
      const second = await repository.track(tx, {
        repo: REPO,
        number: 501,
        reason: 'watching',
        syncedAt: NOW,
        nextPollAt: null,
      });
      return { first, second, rows: await repository.listTracked(tx) };
    });
    expect(seen.second.id).toBe(seen.first.id);
    expect(seen.second.trackReason).toBe('mine');
    expect(seen.rows.filter((row) => row.number === 501)).toHaveLength(1);
  });

  it('retracks an untracked pull request with the new reason', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const first = await repository.track(tx, {
        repo: REPO,
        number: 502,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: NOW,
      });
      await repository.updatePollOnly(tx, first.id, { nextPollAt: null, isTracked: false });
      const untracked = await repository.findById(tx, first.id);
      const again = await repository.track(tx, {
        repo: REPO,
        number: 502,
        reason: 'manual',
        syncedAt: NOW,
        nextPollAt: NOW,
      });
      return { untracked, again };
    });
    expect(seen.untracked?.isTracked).toBe(false);
    expect(seen.again.isTracked).toBe(true);
    expect(seen.again.trackReason).toBe('manual');
  });

  it('stores a synced snapshot idempotently and exposes the previous snapshot before the second sync', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const pr = await repository.track(tx, {
        repo: REPO,
        number: 503,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: NOW,
      });
      const before = await repository.findById(tx, pr.id);
      await repository.persistSync(tx, syncInput(pr.id, 503));
      const previous = await repository.findById(tx, pr.id);
      await repository.persistSync(
        tx,
        syncInput(pr.id, 503, {
          etag: 'etag-2',
          snapshot: { ...snapshotFor(503), pr: { ...snapshotFor(503).pr, unresolvedThreads: 0 } },
          events: [],
        }),
      );
      const latest = await repository.findById(tx, pr.id);
      return {
        before,
        previous,
        latest,
        checks: await count(tx, 'pr_check', pr.id),
        reviews: await count(tx, 'pr_review', pr.id),
        threads: await count(tx, 'pr_thread', pr.id),
        events: await count(tx, 'pr_event', pr.id),
        branches: await repository.listBranchSnapshots(tx),
      };
    });
    expect(seen.before?.snapshot).toBeNull();
    expect(seen.previous?.snapshot?.pr.unresolvedThreads).toBe(2);
    expect(seen.previous?.headSha).toBe(HEAD);
    expect(seen.previous?.ciState).toBe('passing');
    expect(seen.latest?.snapshot?.pr.unresolvedThreads).toBe(0);
    expect(seen.latest?.etag).toBe('etag-2');
    expect(seen.checks).toBe(1);
    expect(seen.reviews).toBe(1);
    expect(seen.threads).toBe(1);
    expect(seen.events).toBe(2);
    expect(seen.branches).toContainEqual({
      ref: `${REPO}#503`,
      repo: REPO,
      number: 503,
      state: 'OPEN',
      baseRef: 'main',
      headRef: 'feature-503',
    });
  });

  it('selects pull requests due for polling and skips untracked, future and old merged ones', async () => {
    const due = await rolledBackAs('app', async (tx) => {
      const make = async (
        number: number,
        nextPollAt: Date | null,
        mergedAt: Date | null,
        tracked = true,
      ): Promise<void> => {
        const pr = await repository.track(tx, {
          repo: REPO,
          number,
          reason: 'mine',
          syncedAt: NOW,
          nextPollAt,
        });
        await repository.persistSync(
          tx,
          syncInput(pr.id, number, {
            nextPollAt,
            mergedAt,
            isTracked: tracked,
            snapshot: snapshotFor(number, mergedAt === null ? 'OPEN' : 'MERGED'),
          }),
        );
      };
      await make(510, new Date(NOW.getTime() - 1000), null);
      await make(511, new Date(NOW.getTime() + 1000), null);
      await make(512, new Date(NOW.getTime() - 1000), new Date(NOW.getTime() - 2 * DAY));
      await make(513, new Date(NOW.getTime() - 1000), new Date(NOW.getTime() - 9 * DAY));
      await make(514, new Date(NOW.getTime() - 1000), null, false);
      return (await repository.listDueForPoll(tx, NOW)).map((row) => row.number);
    });
    expect(due).toContain(510);
    expect(due).toContain(512);
    expect(due).not.toContain(511);
    expect(due).not.toContain(513);
    expect(due).not.toContain(514);
  });

  it('adds a dependency once and returns the existing edge for a duplicate', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const a = await repository.track(tx, {
        repo: REPO,
        number: 520,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      const b = await repository.track(tx, {
        repo: REPO,
        number: 521,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      const input = {
        fromPrId: a.id,
        toPrId: b.id,
        toRef: null,
        gate: null,
        kind: 'merge_after' as const,
        environment: null,
        source: 'human' as const,
        status: 'open' as const,
      };
      const first = await repository.insertDependency(tx, input);
      const second = await repository.insertDependency(tx, input);
      await repository.updateDependency(tx, first.id, { status: 'satisfied' });
      return {
        first,
        second,
        stored: await repository.findDependencyById(tx, first.id),
        all: (await repository.listDependenciesForPr(tx, a.id)).length,
        resolved: await repository.resolvePrIdByRef(tx, `${REPO}#521`),
        missing: await repository.resolvePrIdByRef(tx, `${REPO}#99999`),
        b,
      };
    });
    expect(seen.second.id).toBe(seen.first.id);
    expect(seen.first.toRef).toBe(`${REPO}#521`);
    expect(seen.stored?.status).toBe('satisfied');
    expect(seen.all).toBe(1);
    expect(seen.resolved).toBe(seen.b.id);
    expect(seen.missing).toBeNull();
  });

  it('keeps an unresolved target reference and a gate on an edge', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const a = await repository.track(tx, {
        repo: REPO,
        number: 522,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      const unresolved = await repository.insertDependency(tx, {
        fromPrId: a.id,
        toPrId: null,
        toRef: `${REPO}#9001`,
        gate: null,
        kind: 'stacked_on',
        environment: null,
        source: 'inferred',
        status: 'open',
      });
      const gated = await repository.insertDependency(tx, {
        fromPrId: a.id,
        toPrId: null,
        toRef: `${REPO}#9002`,
        gate: 'release-window',
        kind: 'deploy_after',
        environment: 'staging',
        source: 'body_marker',
        status: 'open',
      });
      const target = await repository.track(tx, {
        repo: REPO,
        number: 9001,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      await repository.updateDependency(tx, unresolved.id, { toPrId: target.id });
      return {
        unresolved,
        gated,
        resolvedNow: await repository.findDependencyById(tx, unresolved.id),
        reloaded: await repository.findDependencyById(tx, gated.id),
      };
    });
    expect(seen.unresolved.toRef).toBe(`${REPO}#9001`);
    expect(seen.unresolved.toPrId).toBeNull();
    expect(seen.gated.gate).toBe('release-window');
    expect(seen.reloaded?.toRef).toBe(`${REPO}#9002`);
    expect(seen.reloaded?.environment).toBe('staging');
    expect(seen.resolvedNow?.toPrId).not.toBeNull();
  });

  it('replaces the dependency rows of the synced pull request', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const a = await repository.track(tx, {
        repo: REPO,
        number: 523,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      const b = await repository.track(tx, {
        repo: REPO,
        number: 524,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      const edge = {
        fromPrId: a.id,
        toPrId: b.id,
        toRef: `${REPO}#524`,
        gate: null,
        kind: 'stacked_on' as const,
        environment: null,
        source: 'inferred' as const,
        status: 'open' as const,
      };
      await repository.persistSync(tx, syncInput(a.id, 523, { dependencies: [edge] }));
      await repository.persistSync(tx, syncInput(a.id, 523, { dependencies: [edge] }));
      const afterTwo = await repository.listDependenciesForPr(tx, a.id);
      await repository.persistSync(tx, syncInput(a.id, 523, { dependencies: [] }));
      return { afterTwo, afterClear: await repository.listDependenciesForPr(tx, a.id) };
    });
    expect(seen.afterTwo).toHaveLength(1);
    expect(seen.afterClear).toHaveLength(0);
  });

  it('refuses an edge from a pull request to itself', async () => {
    const failure = await rolledBackAs('app', async (tx) => {
      const a = await repository.track(tx, {
        repo: REPO,
        number: 525,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      return repository
        .insertDependency(tx, {
          fromPrId: a.id,
          toPrId: a.id,
          toRef: null,
          gate: null,
          kind: 'merge_after',
          environment: null,
          source: 'human',
          status: 'open',
        })
        .catch((error: unknown) => error);
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
  });

  it('records an unknown blocker comment as a pull request event', async () => {
    const events = await rolledBackAs('app', async (tx) => {
      const a = await repository.track(tx, {
        repo: REPO,
        number: 526,
        reason: 'mine',
        syncedAt: NOW,
        nextPollAt: null,
      });
      await repository.recordBlockerCommentUnknown(tx, {
        prId: a.id,
        payloadHash: `sha256:${'c'.repeat(64)}`,
        approvalId: '00000000-0000-4000-8000-000000000001',
        recordedAt: NOW,
      });
      return count(tx, 'pr_event', a.id);
    });
    expect(events).toBe(2);
  });

  it('makes a second graph change wait for the first and then see its edges', async () => {
    const connectionString = databaseUrl as string;
    const repo = 'example-org/lock-test';
    const first = createDatabase({ connectionString });
    const second = createDatabase({ connectionString });
    const cleanup = createDatabase({ connectionString });
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstHasLock: () => void = () => undefined;
    const firstLocked = new Promise<void>((resolve) => {
      firstHasLock = resolve;
    });
    try {
      const seeded = await new PgUnitOfWork(first.db).run(async (tx) => {
        const a = await repository.track(tx, {
          repo,
          number: 1,
          reason: 'mine',
          syncedAt: NOW,
          nextPollAt: null,
        });
        const b = await repository.track(tx, {
          repo,
          number: 2,
          reason: 'mine',
          syncedAt: NOW,
          nextPollAt: null,
        });
        return { a: a.id, b: b.id };
      });
      const firstRun = new PgUnitOfWork(first.db).run(async (tx) => {
        await lockGraph(tx);
        firstHasLock();
        await repository.insertDependency(tx, {
          fromPrId: seeded.a,
          toPrId: seeded.b,
          toRef: null,
          gate: null,
          kind: 'merge_after',
          environment: null,
          source: 'human',
          status: 'open',
        });
        await firstMayCommit;
        order.push('first commits');
      });
      await firstLocked;
      const secondRun = new PgUnitOfWork(second.db).run(async (tx) => {
        await lockGraph(tx);
        order.push('second locked');
        return repository.listAllDependencies(tx);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(order).toEqual([]);
      releaseFirst();
      await firstRun;
      const edges = await secondRun;
      expect(order).toEqual(['first commits', 'second locked']);
      expect(edges.some((edge) => edge.fromPrId === seeded.a && edge.toPrId === seeded.b)).toBe(
        true,
      );
    } finally {
      releaseFirst();
      await sql`DELETE FROM public.pr_dependency WHERE from_pr IN (SELECT id FROM public.pr WHERE repo = ${repo})`
        .execute(cleanup.db)
        .catch(() => undefined);
      await sql`DELETE FROM public.pr WHERE repo = ${repo}`
        .execute(cleanup.db)
        .catch(() => undefined);
      await first.close();
      await second.close();
      await cleanup.close();
    }
  });

  it('returns null for a pull request that is not stored', async () => {
    const seen: StoredPr | null = await rolledBackAs('app', async (tx) =>
      repository.findByRepoNumber(tx, REPO, 987654),
    );
    expect(seen).toBeNull();
  });
});
