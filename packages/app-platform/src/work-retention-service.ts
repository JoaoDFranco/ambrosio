// SPDX-License-Identifier: Apache-2.0
// The work retention job: prunes only uncited expired run logs and rejected contests.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  decideRetention,
  type RetentionCandidate,
  type RetentionCounts,
  type RetentionDecision,
  type RetentionTable,
} from '@ambrosio/domain-platform';
import type { Job } from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';

import type { JobHandler } from './jobs';

export const DEFAULT_RETENTION_BATCH = 500;

export type RetentionCursor = { readonly table: RetentionTable; readonly id: string };

export interface RetentionStore {
  /** Returns up to `limit` rows ordered by (table, id), strictly after `after` when given. */
  candidates(
    tx: Tx,
    input: { now: Iso8601; limit: number; after: RetentionCursor | null },
  ): Promise<Result<readonly RetentionCandidate[]>>;
  prune(tx: Tx, decisions: readonly RetentionDecision[]): Promise<Result<number>>;
  record(tx: Tx, row: { id: string; at: Iso8601; counts: RetentionCounts }): Promise<Result<void>>;
}

type Decide = (
  candidates: readonly RetentionCandidate[],
  now: Iso8601,
) => { decisions: readonly RetentionDecision[]; counts: RetentionCounts };

interface RetentionPorts {
  readonly store: RetentionStore;
  /** Replaces the domain decision function; defaults to the domain policy. */
  readonly decide?: Decide;
}

const TABLES: readonly RetentionTable[] = [
  'public.run_step',
  'work.pending_contest',
  'work.proposal',
  'work.source',
];

function emptyCounts(): Record<RetentionTable, { retained: number; pruned: number }> {
  return {
    'work.source': { retained: 0, pruned: 0 },
    'work.proposal': { retained: 0, pruned: 0 },
    'work.pending_contest': { retained: 0, pruned: 0 },
    'public.run_step': { retained: 0, pruned: 0 },
  };
}

function key(table: string, id: string): string {
  return `${table}\u0000${id}`;
}

function forbiddenPrune(
  decisions: readonly RetentionDecision[],
  candidates: readonly RetentionCandidate[],
): RetentionDecision | undefined {
  const byKey = new Map(
    candidates.map((candidate) => [key(candidate.table, candidate.id), candidate]),
  );
  return decisions.find((decision) => {
    if (decision.action !== 'prune') {
      return false;
    }
    const candidate = byKey.get(key(decision.table, decision.id));
    if (candidate === undefined) {
      return true;
    }
    switch (candidate.table) {
      case 'work.source':
      case 'work.proposal':
        return true;
      case 'work.pending_contest':
        return candidate.state !== 'rejected';
      case 'public.run_step':
        return candidate.citedByEvidence || candidate.citedByUseLedger;
    }
  });
}

export class WorkRetentionService {
  private readonly deps: AppDeps;
  private readonly store: RetentionStore;
  private readonly decide: Decide;

  constructor(deps: AppDeps, ports: RetentionPorts) {
    this.deps = deps;
    this.store = ports.store;
    this.decide = ports.decide ?? decideRetention;
  }

  async run(_ctx: UseCaseContext, input: { batch?: number }): Promise<Result<RetentionCounts>> {
    const limit = input.batch ?? DEFAULT_RETENTION_BATCH;
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'Retention batch size must be a positive integer.'));
    }
    const totals = emptyCounts();
    let after: RetentionCursor | null = null;
    for (;;) {
      const batch = await this.runBatch(limit, after);
      if (isErr(batch)) {
        return batch;
      }
      for (const table of TABLES) {
        totals[table].retained += batch.value.counts[table].retained;
        totals[table].pruned += batch.value.counts[table].pruned;
      }
      if (batch.value.loaded < limit || batch.value.last === null) {
        return ok(totals);
      }
      after = batch.value.last;
    }
  }

  private runBatch(
    limit: number,
    after: RetentionCursor | null,
  ): Promise<Result<{ loaded: number; last: RetentionCursor | null; counts: RetentionCounts }>> {
    return this.deps.uow.run(async (tx) => {
      const now = toIso(this.deps.clock.now());
      const loaded = await this.store.candidates(tx, { now, limit, after });
      if (isErr(loaded)) {
        return loaded;
      }
      const { decisions, counts } = this.decide(loaded.value, now);
      const forged = forbiddenPrune(decisions, loaded.value);
      if (forged !== undefined) {
        return err(
          appError('invariant_violated', 'Retention refused to prune a protected row.', {
            table: forged.table,
            id: forged.id,
          }),
        );
      }
      const pruneIds = decisions.filter((decision) => decision.action === 'prune');
      if (pruneIds.length > 0) {
        const removed = await this.store.prune(tx, pruneIds);
        if (isErr(removed)) {
          return removed;
        }
      }
      const recorded = await this.store.record(tx, {
        id: this.deps.ids.next(),
        at: now,
        counts,
      });
      if (isErr(recorded)) {
        return recorded;
      }
      const lastRow = loaded.value[loaded.value.length - 1];
      return ok({
        loaded: loaded.value.length,
        last: lastRow === undefined ? null : { table: lastRow.table, id: lastRow.id },
        counts,
      });
    });
  }
}

/** Adapts the retention service to the job runner's handler signature. */
export function workRetentionJobHandler(service: WorkRetentionService): JobHandler {
  return async (_job: Job, ctx: UseCaseContext): Promise<Result<void>> => {
    const outcome = await service.run(ctx, {});
    if (isErr(outcome)) {
      return outcome;
    }
    return ok(undefined);
  };
}
