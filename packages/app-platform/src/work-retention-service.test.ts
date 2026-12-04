// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type {
  RetentionCandidate,
  RetentionCounts,
  RetentionDecision,
} from '@ambrosio/domain-platform';
import { ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  WorkRetentionService,
  workRetentionJobHandler,
  type RetentionCursor,
  type RetentionStore,
} from './work-retention-service';

const ctx: UseCaseContext = {
  actor: 'job.worker',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NOW = '2026-03-01T00:00:00.000Z';
const OLD = '2026-01-15T00:00:00.000Z';

function run(id: string, flags: { evidence?: boolean; ledger?: boolean } = {}): RetentionCandidate {
  return {
    table: 'public.run_step',
    id,
    runId: `run-${id}`,
    retrospectiveCompletedAt: OLD,
    citedByEvidence: flags.evidence ?? false,
    citedByUseLedger: flags.ledger ?? false,
  };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class MemoryRetentionStore implements RetentionStore {
  readonly pruned: string[] = [];
  readonly recorded: RetentionCounts[] = [];
  private readonly rows: RetentionCandidate[];

  constructor(rows: readonly RetentionCandidate[]) {
    this.rows = [...rows];
  }

  candidates(
    _tx: Tx,
    input: { now: Iso8601; limit: number; after: RetentionCursor | null },
  ): Promise<Result<readonly RetentionCandidate[]>> {
    const { after } = input;
    const ordered = [...this.rows]
      .sort((a, b) => (a.table === b.table ? compare(a.id, b.id) : compare(a.table, b.table)))
      .filter(
        (row) =>
          after === null ||
          compare(row.table, after.table) > 0 ||
          (row.table === after.table && compare(row.id, after.id) > 0),
      );
    return Promise.resolve(ok(ordered.slice(0, input.limit)));
  }

  prune(_tx: Tx, decisions: readonly RetentionDecision[]): Promise<Result<number>> {
    for (const decision of decisions) {
      this.pruned.push(decision.id);
      const index = this.rows.findIndex((row) => row.id === decision.id);
      if (index >= 0) this.rows.splice(index, 1);
    }
    return Promise.resolve(ok(decisions.length));
  }

  record(
    _tx: Tx,
    row: { id: string; at: Iso8601; counts: RetentionCounts },
  ): Promise<Result<void>> {
    this.recorded.push(row.counts);
    return Promise.resolve(ok(undefined));
  }
}

function deps(): AppDeps {
  return {
    clock: { now: () => new Date(NOW) },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

describe('WorkRetentionService', () => {
  it('retains a 45-day-old run cited by evidence or by the use ledger', async () => {
    const store = new MemoryRetentionStore([
      run('a', { evidence: true }),
      run('b', { ledger: true }),
    ]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, {});
    expect(store.pruned).toEqual([]);
    expect(result.ok && result.value['public.run_step']).toEqual({ retained: 2, pruned: 0 });
  });

  it('prunes an uncited 45-day-old run', async () => {
    const store = new MemoryRetentionStore([run('a'), run('b', { evidence: true })]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, {});
    expect(store.pruned).toEqual(['a']);
    expect(result.ok && result.value['public.run_step'].pruned).toBe(1);
  });

  it('keeps proposals and open contests and prunes rejected contests', async () => {
    const store = new MemoryRetentionStore([
      { table: 'work.proposal', id: 'p' },
      { table: 'work.pending_contest', id: 'open', state: 'open' },
      { table: 'work.pending_contest', id: 'rej', state: 'rejected' },
    ]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, {});
    expect(store.pruned).toEqual(['rej']);
    expect(result.ok && result.value['work.proposal'].retained).toBe(1);
  });

  it('refuses a forged decision to prune a source and prunes nothing', async () => {
    const store = new MemoryRetentionStore([
      { table: 'work.source', id: 's', purgedByPrivacy: false },
      run('a'),
    ]);
    const decide = (candidates: readonly RetentionCandidate[]) => ({
      decisions: candidates.map<RetentionDecision>((candidate) => ({
        id: candidate.id,
        table: candidate.table,
        action: 'prune',
        reason: 'forged',
      })),
      counts: {} as RetentionCounts,
    });
    const result = await new WorkRetentionService(deps(), { store, decide }).run(ctx, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invariant_violated');
    expect(store.pruned).toEqual([]);
  });

  it('processes candidates in batches and totals the pruned counts', async () => {
    const store = new MemoryRetentionStore([
      run('a'),
      run('b'),
      run('c'),
      run('d', { evidence: true }),
    ]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, { batch: 2 });
    expect(store.pruned).toEqual(['a', 'b', 'c']);
    expect(store.recorded.length).toBeGreaterThanOrEqual(2);
    expect(result.ok && result.value['public.run_step']).toEqual({ retained: 1, pruned: 3 });
  });

  it('prunes a prunable row that follows a cited batch', async () => {
    const store = new MemoryRetentionStore([run('a', { evidence: true }), run('b')]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, { batch: 1 });
    expect(store.pruned).toEqual(['b']);
    expect(result.ok && result.value['public.run_step']).toEqual({ retained: 1, pruned: 1 });
  });

  it('rejects a non-positive batch size', async () => {
    const store = new MemoryRetentionStore([]);
    const result = await new WorkRetentionService(deps(), { store }).run(ctx, { batch: 0 });
    expect(result.ok).toBe(false);
  });

  it('runs as a job handler', async () => {
    const store = new MemoryRetentionStore([run('a')]);
    const handler = workRetentionJobHandler(new WorkRetentionService(deps(), { store }));
    const outcome = await handler(
      {
        id: 'j',
        kind: 'work.retention',
        status: 'running',
        dedupeKey: null,
        attempts: 1,
        maxAttempts: 3,
        runAt: new Date(NOW),
        leaseExpiresAt: null,
        lastError: null,
      } as never,
      ctx,
    );
    expect(outcome.ok).toBe(true);
    expect(store.pruned).toEqual(['a']);
  });
});
