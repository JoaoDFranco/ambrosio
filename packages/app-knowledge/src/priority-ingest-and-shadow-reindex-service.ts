// SPDX-License-Identifier: Apache-2.0
// Prioritised ingest lanes with bounded retries and a dead-letter queue, plus shadow re-indexing
// behind an evaluation gate with an atomic swap and rollback.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  err,
  ok,
  toIso,
  type ErrorCode,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type {
  EmbedBatcher,
  IndexStorage,
  IngestJob,
  IngestLane,
  IngestQueue,
  RetrievalEvalGate,
  ShadowIndexBuilder,
  SourceIngestor,
  VectorIndexRegistry,
} from './ports/decision-graph';

export const EMBED_BATCH = 256;
export const BACKFILL_MICRO_BATCH = 100;
export const INGEST_MAX_ATTEMPTS = 3;
export const INGEST_BACKOFF_BASE_MS = 2_000;
/** The model profile used for ingest embeddings when no index is active yet. */
export const DEFAULT_EMBED_PROFILE = 'embedding';

export type DrainCounts = {
  readonly completed: number;
  readonly retried: number;
  readonly deadLettered: number;
};

type JobOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly stage: string; readonly code: ErrorCode };

export type PriorityIngestPorts = {
  readonly queue: IngestQueue;
  readonly ingest: SourceIngestor;
  readonly embed: EmbedBatcher;
  readonly registry: VectorIndexRegistry;
  readonly builder: ShadowIndexBuilder;
  readonly evalGate: RetrievalEvalGate;
};

function addMs(at: Iso8601, ms: number): Iso8601 {
  return toIso(new Date(Date.parse(at) + ms));
}

export class PriorityIngestAndShadowReindexService {
  private readonly deps: AppDeps;
  private readonly ports: PriorityIngestPorts;

  constructor(deps: AppDeps, ports: PriorityIngestPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  enqueue(
    ctx: UseCaseContext,
    input: { readonly lane: IngestLane; readonly sourceId: string; readonly originKey: string },
  ): Promise<Result<{ jobId: string }>> {
    if (input.sourceId.length === 0 || input.originKey.length === 0) {
      return Promise.resolve(
        err(appError('validation_failed', 'a job needs a source id and an origin key')),
      );
    }
    return this.deps.uow.run(async (tx) => {
      const seq = await this.ports.queue.nextSeq(tx, ctx.workspaceId, input.originKey);
      if (!seq.ok) {
        return seq;
      }
      const jobId = this.deps.ids.next();
      const queued = await this.ports.queue.enqueue(tx, {
        id: jobId,
        workspaceId: ctx.workspaceId,
        lane: input.lane,
        originKey: input.originKey,
        sourceId: input.sourceId,
        seq: seq.value,
      });
      if (!queued.ok) {
        return queued;
      }
      return ok({ jobId });
    });
  }

  /**
   * Claims one batch and works it in order. A job whose origin key already had an earlier job fail
   * in this batch stays queued so sequence order holds. Every claimed job is counted exactly once.
   */
  async drain(
    ctx: UseCaseContext,
    input: { readonly signal?: AbortSignal },
  ): Promise<Result<DrainCounts>> {
    const claimed = await this.deps.uow.run((tx) =>
      this.ports.queue.claimNext(tx, {
        workspaceId: ctx.workspaceId,
        now: toIso(this.deps.clock.now()),
        maxBackfill: BACKFILL_MICRO_BATCH,
      }),
    );
    if (!claimed.ok) {
      return claimed;
    }
    let completed = 0;
    let retried = 0;
    let deadLettered = 0;
    const blocked = new Set<string>();
    for (const job of claimed.value) {
      if (input.signal?.aborted === true) {
        return err(appError('cancelled', 'the ingest drain was cancelled'));
      }
      if (blocked.has(job.originKey)) {
        retried += 1;
        continue;
      }
      const outcome = await this.process(ctx, job);
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind === 'completed') {
        const done = await this.deps.uow.run((tx) => this.ports.queue.complete(tx, job.id));
        if (!done.ok) {
          return done;
        }
        completed += 1;
        continue;
      }
      blocked.add(job.originKey);
      const failure = outcome.value;
      const settled = await this.deps.uow.run((tx) => this.recordFailure(tx, job, failure));
      if (!settled.ok) {
        return settled;
      }
      if (settled.value === 'dead_lettered') {
        deadLettered += 1;
      } else {
        retried += 1;
      }
    }
    return ok({ completed, retried, deadLettered });
  }

  replayDeadLetters(
    ctx: UseCaseContext,
    dlqIds: readonly string[],
  ): Promise<Result<{ requeued: number }>> {
    void ctx;
    if (dlqIds.length === 0) {
      return Promise.resolve(ok({ requeued: 0 }));
    }
    return this.deps.uow.run(async (tx) => {
      const replayed = await this.ports.queue.replay(tx, dlqIds);
      if (!replayed.ok) {
        return replayed;
      }
      return ok({ requeued: replayed.value });
    });
  }

  /** A rejected candidate is an ok outcome and leaves the active index untouched. */
  async reindex(
    ctx: UseCaseContext,
    input: { readonly modelProfile: string; readonly storage: IndexStorage },
  ): Promise<Result<{ indexId: string; outcome: 'swapped' | 'rejected' }>> {
    if (!this.deps.toggles.isOn('retrieval.shadowReindex')) {
      return err(appError('toggle_off', 'shadow re-indexing is off'));
    }
    const indexId = this.deps.ids.next();
    const started = await this.deps.uow.run(async (tx) => {
      const active = await this.ports.registry.active(tx, ctx.workspaceId);
      if (!active.ok) {
        return active;
      }
      const created = await this.ports.registry.createShadow(tx, {
        id: indexId,
        workspaceId: ctx.workspaceId,
        modelProfile: input.modelProfile,
        storage: input.storage,
      });
      if (!created.ok) {
        return created;
      }
      return ok(active.value?.id ?? null);
    });
    if (!started.ok) {
      return started;
    }
    const baselineIndexId = started.value;

    const built = await this.ports.builder.build({ indexId, modelProfile: input.modelProfile });
    if (!built.ok) {
      const rejected = await this.setStatus(indexId, 'rejected');
      return rejected.ok ? built : rejected;
    }
    const evaluating = await this.setStatus(indexId, 'evaluating');
    if (!evaluating.ok) {
      return evaluating;
    }
    const verdict = await this.ports.evalGate.compare({
      baselineIndexId,
      candidateIndexId: indexId,
    });
    if (!verdict.ok) {
      const rejected = await this.setStatus(indexId, 'rejected');
      return rejected.ok ? verdict : rejected;
    }
    if (!verdict.value.passed) {
      const rejected = await this.setStatus(indexId, 'rejected');
      if (!rejected.ok) {
        return rejected;
      }
      return ok({ indexId, outcome: 'rejected' });
    }
    const swapped = await this.deps.uow.run(async (tx) => {
      const active = await this.ports.registry.active(tx, ctx.workspaceId);
      if (!active.ok) {
        return active;
      }
      if ((active.value?.id ?? null) !== baselineIndexId) {
        const rejected = await this.ports.registry.setStatus(tx, indexId, 'rejected');
        return rejected.ok ? ok('rejected' as const) : rejected;
      }
      const done = await this.swapIndexes(tx, ctx.workspaceId, indexId, baselineIndexId);
      return done.ok ? ok('swapped' as const) : done;
    });
    if (!swapped.ok) {
      return swapped;
    }
    return ok({ indexId, outcome: swapped.value });
  }

  /** Swaps back to the most recently retired index. */
  rollback(ctx: UseCaseContext): Promise<Result<void>> {
    return this.deps.uow.run(async (tx) => {
      const retired = await this.ports.registry.latestRetired(tx, ctx.workspaceId);
      if (!retired.ok) {
        return retired;
      }
      if (retired.value === null) {
        return err(appError('precondition_failed', 'there is no retired index to restore'));
      }
      const active = await this.ports.registry.active(tx, ctx.workspaceId);
      if (!active.ok) {
        return active;
      }
      return this.swapIndexes(tx, ctx.workspaceId, retired.value.id, active.value?.id ?? null);
    });
  }

  private async swapIndexes(
    tx: Tx,
    workspaceId: string,
    promoteId: string,
    retireId: string | null,
  ): Promise<Result<void>> {
    const swapped = await this.ports.registry.swap(tx, { workspaceId, promoteId, retireId });
    if (!swapped.ok) {
      return swapped;
    }
    if (retireId !== null) {
      const retired = await this.ports.registry.setStatus(tx, retireId, 'retired');
      if (!retired.ok) {
        return retired;
      }
    }
    return this.ports.registry.setStatus(tx, promoteId, 'active');
  }

  private setStatus(indexId: string, status: 'evaluating' | 'rejected'): Promise<Result<void>> {
    return this.deps.uow.run((tx) => this.ports.registry.setStatus(tx, indexId, status));
  }

  private async process(ctx: UseCaseContext, job: IngestJob): Promise<Result<JobOutcome>> {
    const jobCtx: UseCaseContext = { ...ctx, workspaceId: job.workspaceId };
    const ingested = await this.ports.ingest.ingest(jobCtx, job.sourceId);
    if (!ingested.ok) {
      return ok({ kind: 'failed', stage: 'ingest', code: ingested.error.code });
    }
    const profile = await this.embedProfile(job.workspaceId);
    if (!profile.ok) {
      return profile;
    }
    const vectors: Float32Array[] = [];
    let modelVersion: string | null = null;
    const chunks = ingested.value.chunks;
    for (let start = 0; start < chunks.length; start += EMBED_BATCH) {
      const embedded = await this.ports.embed.embed({
        texts: chunks.slice(start, start + EMBED_BATCH),
        modelProfile: profile.value,
      });
      if (!embedded.ok) {
        return ok({ kind: 'failed', stage: 'embed', code: embedded.error.code });
      }
      vectors.push(...embedded.value.vectors);
      modelVersion = embedded.value.modelVersion;
    }
    if (modelVersion !== null) {
      const stored = await this.ports.ingest.storeEmbeddings(jobCtx, {
        sourceId: job.sourceId,
        vectors,
        modelVersion,
      });
      if (!stored.ok) {
        return ok({ kind: 'failed', stage: 'embed', code: stored.error.code });
      }
    }
    return ok({ kind: 'completed' });
  }

  private embedProfile(workspaceId: string): Promise<Result<string>> {
    return this.deps.uow.read(async (tx) => {
      const active = await this.ports.registry.active(tx, workspaceId);
      if (!active.ok) {
        return active;
      }
      return ok(active.value?.modelProfile ?? DEFAULT_EMBED_PROFILE);
    });
  }

  private async recordFailure(
    tx: Tx,
    job: IngestJob,
    failure: { readonly stage: string; readonly code: ErrorCode },
  ): Promise<Result<'retried' | 'dead_lettered'>> {
    const attempt = job.attempts + 1;
    const now = toIso(this.deps.clock.now());
    if (attempt >= INGEST_MAX_ATTEMPTS) {
      const dead = await this.ports.queue.deadLetter(tx, {
        jobId: job.id,
        stage: failure.stage,
        error: failure.code,
        payloadRef: `source:${job.sourceId}`,
        at: now,
      });
      return dead.ok ? ok('dead_lettered') : dead;
    }
    const recorded = await this.ports.queue.recordAttempt(tx, {
      jobId: job.id,
      attempt,
      error: failure.code,
      nextAt: addMs(now, INGEST_BACKOFF_BASE_MS * 2 ** (attempt - 1)),
    });
    return recorded.ok ? ok('retried') : recorded;
  }
}
