// SPDX-License-Identifier: Apache-2.0
import type { AppDeps } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import {
  BACKFILL_MICRO_BATCH,
  EMBED_BATCH,
  INGEST_BACKOFF_BASE_MS,
  PriorityIngestAndShadowReindexService,
} from './priority-ingest-and-shadow-reindex-service';
import {
  FakeEmbedBatcher,
  FakeRetrievalEvalGate,
  FakeShadowIndexBuilder,
  FakeSourceIngestor,
  InMemoryIngestQueue,
  InMemoryVectorIndexRegistry,
  MutableClock,
  TEST_WORKSPACE_ID,
  sequentialIds,
  testContext,
} from './testing';

const ctx = testContext();

function build(toggles = new StaticToggles()) {
  const clock = new MutableClock('2026-03-01T12:00:00.000Z');
  const deps: AppDeps = {
    clock,
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles,
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const queue = new InMemoryIngestQueue();
  const ingest = new FakeSourceIngestor();
  const embed = new FakeEmbedBatcher();
  const registry = new InMemoryVectorIndexRegistry();
  const builder = new FakeShadowIndexBuilder();
  const evalGate = new FakeRetrievalEvalGate();
  const service = new PriorityIngestAndShadowReindexService(deps, {
    queue,
    ingest,
    embed,
    registry,
    builder,
    evalGate,
  });
  return { service, clock, queue, ingest, embed, registry, builder, evalGate };
}

describe('PriorityIngestAndShadowReindexService drain', () => {
  it('serves live jobs before backfill jobs', async () => {
    const h = build();
    await h.service.enqueue(ctx, { lane: 'backfill', sourceId: 'old', originKey: 'o1' });
    await h.service.enqueue(ctx, { lane: 'live', sourceId: 'new', originKey: 'o2' });
    const first = await h.service.drain(ctx, {});
    expect(first).toEqual({ ok: true, value: { completed: 1, retried: 0, deadLettered: 0 } });
    expect(h.ingest.ingested).toEqual(['new']);
    await h.service.drain(ctx, {});
    expect(h.ingest.ingested).toEqual(['new', 'old']);
    expect(BACKFILL_MICRO_BATCH).toBe(100);
  });

  it('keeps sequence order within one origin key', async () => {
    const h = build();
    await h.service.enqueue(ctx, { lane: 'live', sourceId: 'v1', originKey: 'doc' });
    await h.service.enqueue(ctx, { lane: 'live', sourceId: 'v2', originKey: 'doc' });
    h.ingest.failures.set('v1', 'unavailable');
    const result = await h.service.drain(ctx, {});
    expect(result).toEqual({ ok: true, value: { completed: 0, retried: 2, deadLettered: 0 } });
    expect(h.ingest.ingested).toEqual(['v1']);
    h.ingest.failures.clear();
    h.clock.advanceMs(INGEST_BACKOFF_BASE_MS);
    await h.service.drain(ctx, {});
    expect(h.ingest.ingested).toEqual(['v1', 'v1', 'v2']);
  });

  it('splits 600 chunks into batches of 256, 256 and 88 and stamps the model version', async () => {
    const h = build();
    h.ingest.chunkCounts.set('big', 600);
    await h.service.enqueue(ctx, { lane: 'live', sourceId: 'big', originKey: 'o' });
    await h.service.drain(ctx, {});
    expect(h.embed.batchSizes).toEqual([EMBED_BATCH, EMBED_BATCH, 88]);
    expect(h.ingest.stored).toEqual([{ sourceId: 'big', vectors: 600, modelVersion: 'embed-v1' }]);
  });

  it('dead-letters on the third failure with doubling backoff and replays it', async () => {
    const h = build();
    h.ingest.failures.set('bad', 'external_failed');
    const queued = await h.service.enqueue(ctx, { lane: 'live', sourceId: 'bad', originKey: 'o' });
    expect(queued.ok).toBe(true);
    const start = Date.parse('2026-03-01T12:00:00.000Z');

    await h.service.drain(ctx, {});
    h.clock.advanceMs(INGEST_BACKOFF_BASE_MS);
    await h.service.drain(ctx, {});
    h.clock.advanceMs(INGEST_BACKOFF_BASE_MS * 2);
    const last = await h.service.drain(ctx, {});

    expect(h.queue.attemptsRecorded.map((a) => Date.parse(a.nextAt) - start)).toEqual([
      INGEST_BACKOFF_BASE_MS,
      INGEST_BACKOFF_BASE_MS * 3,
    ]);
    expect(last).toEqual({ ok: true, value: { completed: 0, retried: 0, deadLettered: 1 } });
    expect(h.queue.deadLetters).toHaveLength(1);
    expect(h.queue.deadLetters[0]).toMatchObject({ stage: 'ingest', error: 'external_failed' });

    h.ingest.failures.clear();
    const replayed = await h.service.replayDeadLetters(ctx, ['dlq-1']);
    expect(replayed).toEqual({ ok: true, value: { requeued: 1 } });
    const after = await h.service.drain(ctx, {});
    expect(after).toEqual({ ok: true, value: { completed: 1, retried: 0, deadLettered: 0 } });
  });

  it('counts every claimed job exactly once', async () => {
    const h = build();
    for (const [index, source] of ['a', 'b', 'c', 'd'].entries()) {
      await h.service.enqueue(ctx, {
        lane: 'live',
        sourceId: source,
        originKey: `o${String(index)}`,
      });
    }
    h.ingest.failures.set('b', 'unavailable');
    const result = await h.service.drain(ctx, {});
    expect(
      result.ok && result.value.completed + result.value.retried + result.value.deadLettered,
    ).toBe(4);
  });

  it('stops with a cancelled error when the signal is aborted', async () => {
    const h = build();
    await h.service.enqueue(ctx, { lane: 'live', sourceId: 'a', originKey: 'o' });
    const controller = new AbortController();
    controller.abort();
    const result = await h.service.drain(ctx, { signal: controller.signal });
    expect(!result.ok && result.error.code).toBe('cancelled');
  });
});

describe('PriorityIngestAndShadowReindexService reindex', () => {
  it('rejects a degraded candidate and keeps the active index', async () => {
    const h = build();
    h.registry.seedActive('idx-old', TEST_WORKSPACE_ID);
    h.evalGate.verdict = { recallAt10Delta: -0.1, ndcgDelta: -0.1, passed: false };
    const result = await h.service.reindex(ctx, {
      modelProfile: 'embedding-b',
      storage: 'halfvec',
    });
    expect(result.ok && result.value.outcome).toBe('rejected');
    expect(h.registry.alias).toBe('idx-old');
    const rejected = h.registry.rows.get(result.ok ? result.value.indexId : '');
    expect(rejected?.status).toBe('rejected');
  });

  it('swaps a passing candidate in and rolls back to the retired index', async () => {
    const h = build();
    h.registry.seedActive('idx-old', TEST_WORKSPACE_ID);
    const result = await h.service.reindex(ctx, {
      modelProfile: 'embedding-b',
      storage: 'float32',
    });
    expect(result.ok && result.value.outcome).toBe('swapped');
    const newId = result.ok ? result.value.indexId : '';
    expect(h.registry.alias).toBe(newId);
    expect(h.registry.rows.get(newId)?.status).toBe('active');
    expect(h.registry.rows.get('idx-old')?.status).toBe('retired');
    expect(h.evalGate.comparisons[0]?.baselineIndexId).toBe('idx-old');

    const rolled = await h.service.rollback(ctx);
    expect(rolled.ok).toBe(true);
    expect(h.registry.alias).toBe('idx-old');
    expect(h.registry.rows.get(newId)?.status).toBe('retired');
  });

  it('rejects a passing candidate when the active index changed during evaluation', async () => {
    const h = build();
    h.registry.seedActive('idx-old', TEST_WORKSPACE_ID);
    h.registry.seedActive('idx-other', TEST_WORKSPACE_ID);
    h.registry.alias = 'idx-old';
    const compare = h.evalGate.compare.bind(h.evalGate);
    h.evalGate.compare = async (input) => {
      h.registry.alias = 'idx-other';
      return compare(input);
    };
    const result = await h.service.reindex(ctx, { modelProfile: 'p', storage: 'float32' });
    expect(result.ok && result.value.outcome).toBe('rejected');
    expect(h.registry.alias).toBe('idx-other');
    expect(h.registry.rows.get(result.ok ? result.value.indexId : '')?.status).toBe('rejected');
  });

  it('fails a rollback when nothing was retired', async () => {
    const h = build();
    h.registry.seedActive('idx-old', TEST_WORKSPACE_ID);
    const result = await h.service.rollback(ctx);
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('returns toggle off when shadow re-indexing is disabled', async () => {
    const h = build(new StaticToggles({ 'retrieval.shadowReindex': 'off' }));
    const result = await h.service.reindex(ctx, { modelProfile: 'p', storage: 'float32' });
    expect(!result.ok && result.error.code).toBe('toggle_off');
    expect(h.builder.built).toEqual([]);
  });
});
