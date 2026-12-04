// SPDX-License-Identifier: Apache-2.0
import { createEvent, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { RetrievalQuery, RetrievalResult } from './retrieval-v2-service';
import {
  TEST_WORKSPACE_ID,
  buildRetrievalHarness,
  indexUnit,
  relationEdge,
  type RetrievalHarness,
} from './testing';

const OTHER_WORKSPACE = '99999999-9999-4999-8999-999999999999';
const QUERY: RetrievalQuery = { text: 'refund policy', scopes: [] };

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function keys(result: RetrievalResult): readonly string[] {
  return result.hits.map((hit) => hit.unitKey);
}

async function retrieve(
  h: RetrievalHarness,
  query: RetrievalQuery = QUERY,
): Promise<RetrievalResult> {
  return value(await h.retrieval.retrieve(h.ctx(), query));
}

function publishedEvent(h: RetrievalHarness, scopes?: readonly string[]) {
  return createEvent(
    {
      type: 'changeset.published',
      aggregate: 'changeset',
      aggregateId: 'changeset-1',
      payload: {
        workspaceId: TEST_WORKSPACE_ID,
        changesetId: 'changeset-1',
        watermark: 2,
        batchHash: 'sha256:x',
        overridden: false,
        ...(scopes !== undefined ? { scopes } : {}),
      },
      actor: 'owner.example',
    },
    h.clock,
  );
}

function revisedEvent(h: RetrievalHarness, scopes: readonly string[]) {
  return createEvent(
    {
      type: 'ku.revised',
      aggregate: 'unit',
      aggregateId: 'unit-1',
      payload: { workspaceId: TEST_WORKSPACE_ID, scopes },
      actor: 'owner.example',
    },
    h.clock,
  );
}

describe('RetrievalService scoping', () => {
  it('excludes a hit from another workspace when no link permits it', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/own'),
      indexUnit('rules/foreign', { workspaceId: OTHER_WORKSPACE }),
    ];
    expect(keys(await retrieve(h))).toEqual(['rules/own']);
  });

  it('keeps a hit from another workspace when an explicit link permits it', async () => {
    const h = buildRetrievalHarness();
    h.links.allow(TEST_WORKSPACE_ID, OTHER_WORKSPACE);
    h.index.lexicalUnits = [
      indexUnit('rules/own'),
      indexUnit('rules/foreign', { workspaceId: OTHER_WORKSPACE }),
    ];
    const result = await retrieve(h);
    expect(keys(result)).toEqual(['rules/own', 'rules/foreign']);
    expect(result.hits[1]?.scoreTrace.filtersPassed).toContain('workspace_link');
  });

  it('treats a failed link check as no link', async () => {
    const h = buildRetrievalHarness();
    h.links.fail = true;
    h.index.lexicalUnits = [indexUnit('rules/foreign', { workspaceId: OTHER_WORKSPACE })];
    expect(keys(await retrieve(h))).toEqual([]);
  });

  it('passes the workspace, ceiling and watermark to every channel as hard filters', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h, { ...QUERY, watermark: 7 });
    expect(h.index.lastQuery?.filters).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      classificationCeiling: 'internal',
      watermark: 7,
      requireAccepted: true,
    });
  });

  it('drops units that are unpublished at the watermark or outside their validity window', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/current'),
      indexUnit('rules/future', { changeset: { published: true, watermark: 9 } }),
      indexUnit('rules/staged', { changeset: { published: false, watermark: 1 } }),
      indexUnit('rules/expired', { validTo: { value: '2000-01-01', precision: 'day' } }),
      indexUnit('rules/proposed', { unitStatus: 'proposed' }),
    ];
    expect(keys(await retrieve(h, { ...QUERY, watermark: 1 }))).toEqual(['rules/current']);
  });
});

describe('RetrievalService classification', () => {
  it('never serves restricted, unknown or above-ceiling units', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/ok'),
      indexUnit('rules/restricted', { classification: 'restricted' }),
      indexUnit('rules/unknown', { classification: 'mystery' }),
      indexUnit('rules/confidential', { classification: 'confidential' }),
    ];
    expect(keys(await retrieve(h))).toEqual(['rules/ok']);
  });

  it('clamps a restricted ceiling so restricted units stay out', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/restricted', { classification: 'restricted' }),
      indexUnit('rules/confidential', { classification: 'confidential' }),
    ];
    const result = await retrieve(h, { ...QUERY, classificationCeiling: 'restricted' });
    expect(keys(result)).toEqual(['rules/confidential']);
  });

  it('applies the policy filter again on a cache hit after a reclassification', async () => {
    const h = buildRetrievalHarness();
    const secret = indexUnit('rules/secret');
    h.index.lexicalUnits = [indexUnit('rules/open'), secret];
    const first = await retrieve(h);
    expect(keys(first)).toEqual(['rules/open', 'rules/secret']);
    expect(h.cache.puts).toBe(1);

    h.index.reclassify(secret.unitId, 'restricted');
    const second = await retrieve(h);
    expect(second.cacheHit).toBe(true);
    expect(keys(second)).toEqual(['rules/open']);
  });

  it('drops a cached unit the index can no longer see', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h);
    h.index.lexicalUnits = [];
    h.index.reclassify(indexUnit('rules/a').unitId, 'weird');
    const second = await retrieve(h);
    expect(second.cacheHit).toBe(true);
    expect(second.hits).toEqual([]);
  });
});

describe('RetrievalService channels and toggles', () => {
  it('does not call the semantic channel while retrieval.semantic is off', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h);
    expect(h.index.calls.semantic).toBe(0);
    expect(h.index.calls.lexical).toBe(1);
    expect(h.index.calls.structural).toBe(1);
  });

  it('calls the semantic channel once while retrieval.semantic is on', async () => {
    const h = buildRetrievalHarness({ 'retrieval.semantic': 'on' });
    h.index.semanticUnits = [indexUnit('rules/vec')];
    const result = await retrieve(h);
    expect(h.index.calls.semantic).toBe(1);
    expect(result.hits[0]?.scoreTrace.ranks.vector).toBe(1);
    expect(h.index.lastQuery?.shaped.vec).toEqual(['refund policy']);
  });

  it('degrades on a semantic failure, keeps the other hits and does not cache the result', async () => {
    const h = buildRetrievalHarness({ 'retrieval.semantic': 'on' });
    h.index.lexicalUnits = [indexUnit('rules/a')];
    h.index.failing.add('semantic');
    const result = await retrieve(h);
    expect(result.degradedChannels).toEqual(['semantic']);
    expect(keys(result)).toEqual(['rules/a']);
    expect(h.cache.puts).toBe(0);
    expect(h.logger.entries.some((entry) => entry.level === 'warn')).toBe(true);
  });

  it('returns unavailable when the lexical channel fails', async () => {
    const h = buildRetrievalHarness();
    h.index.failing.add('lexical');
    const result = await h.retrieval.retrieve(h.ctx(), QUERY);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('unavailable');
  });

  it('returns unavailable when the structural channel fails', async () => {
    const h = buildRetrievalHarness();
    h.index.failing.add('structural');
    const result = await h.retrieval.retrieve(h.ctx(), QUERY);
    expect(!result.ok && result.error.code).toBe('unavailable');
  });

  it('rejects an empty query and an invalid pinned watermark', async () => {
    const h = buildRetrievalHarness();
    const empty = await h.retrieval.retrieve(h.ctx(), { text: '  ', scopes: [] });
    expect(!empty.ok && empty.error.code).toBe('validation_failed');
    const negative = await h.retrieval.retrieve(h.ctx(), { ...QUERY, watermark: -1 });
    expect(!negative.ok && negative.error.code).toBe('validation_failed');
  });

  it('passes touched paths and symbols to the structural channel', async () => {
    const h = buildRetrievalHarness();
    await retrieve(h, { ...QUERY, touchedPaths: ['src/a.ts'], symbols: ['refundTotal'] });
    expect(h.index.lastQuery?.touchedPaths).toEqual(['src/a.ts']);
    expect(h.index.lastQuery?.symbols).toEqual(['refundTotal']);
  });

  it('weighs only the original query lists as primary against its sub-queries', async () => {
    const h = buildRetrievalHarness();
    const [lowId, highId] = [indexUnit('rules/one'), indexUnit('rules/two')].sort((a, b) =>
      a.unitId < b.unitId ? -1 : 1,
    );
    if (lowId === undefined || highId === undefined) {
      throw new Error('expected two units');
    }
    h.index.lexicalUnitsByQuery.set('refund_policy', [highId, lowId]);
    h.index.lexicalUnitsByQuery.set('refund policy', [lowId, highId]);
    const result = await retrieve(h, { text: 'refund_policy', scopes: [] });
    expect(h.index.calls.lexical).toBe(2);
    expect(keys(result)).toEqual([highId.unitKey, lowId.unitKey]);
    expect(result.hits[0]?.scoreTrace.ranks.lexical).toBe(1);
    expect(result.hits[0]?.scoreTrace.fusedScore).toBeGreaterThan(
      result.hits[1]?.scoreTrace.fusedScore ?? 0,
    );
  });

  it('honours the requested limit', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = ['a', 'b', 'c', 'd'].map((key) => indexUnit(`rules/${key}`));
    expect(keys(await retrieve(h, { ...QUERY, limit: 2 }))).toEqual(['rules/a', 'rules/b']);
  });
});

describe('RetrievalService ranking', () => {
  it('keeps a rank-1 exact code-anchor hit first under the rerank blend with a mediocre rerank score', async () => {
    const h = buildRetrievalHarness({ 'retrieval.rerank': 'on' });
    const anchor = indexUnit('code/anchor');
    const b = indexUnit('rules/b');
    const c = indexUnit('rules/c');
    h.index.structuralUnits = [anchor];
    h.index.lexicalUnits = [b, c, anchor];
    h.reranker.scores = new Map([
      [anchor.unitId, 0.5],
      [b.unitId, 1],
      [c.unitId, 0],
    ]);
    const result = await retrieve(h);
    expect(h.reranker.calls).toBe(1);
    expect(keys(result)).toEqual(['code/anchor', 'rules/b', 'rules/c']);
    expect(result.hits[0]?.scoreTrace.rerankScore).toBe(0.5);
    expect(result.hits[0]?.scoreTrace.ranks).toEqual({ lexical: 3, structural: 1, vector: null });
  });

  it('reranks only when both retrieval.rerank and models.local are on', async () => {
    const off = buildRetrievalHarness({ 'retrieval.rerank': 'on', 'models.local': 'off' });
    off.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(off);
    expect(off.reranker.calls).toBe(0);

    const none = buildRetrievalHarness();
    none.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(none);
    expect(none.reranker.calls).toBe(0);
  });

  it('degrades on a rerank failure, keeps the fused order and does not cache the result', async () => {
    const h = buildRetrievalHarness({ 'retrieval.rerank': 'on' });
    h.index.lexicalUnits = [indexUnit('rules/a'), indexUnit('rules/b')];
    h.reranker.fail = true;
    const result = await retrieve(h);
    expect(result.degradedChannels).toEqual(['rerank']);
    expect(keys(result)).toEqual(['rules/a', 'rules/b']);
    expect(result.hits[0]?.scoreTrace.rerankScore).toBeNull();
    expect(h.cache.puts).toBe(0);
  });

  it('scores a neighbour of a hub below a neighbour of a low-degree node', async () => {
    const h = buildRetrievalHarness();
    const seed = indexUnit('rules/seed');
    const hub = indexUnit('rules/hub');
    const quiet = indexUnit('rules/quiet');
    const behindHub = indexUnit('rules/behind-hub');
    const behindQuiet = indexUnit('rules/behind-quiet');
    h.index.lexicalUnits = [seed];
    h.index.edges = [
      relationEdge(seed, hub),
      relationEdge(seed, quiet),
      relationEdge(hub, behindHub),
      relationEdge(quiet, behindQuiet),
    ];
    h.index.degreeByUnit = new Map([
      [hub.unitId, 200],
      [quiet.unitId, 2],
    ]);
    const result = await retrieve(h);
    const order = keys(result);
    expect(order.indexOf('rules/behind-quiet')).toBeLessThan(order.indexOf('rules/behind-hub'));
    const quietHit = result.hits.find((hit) => hit.unitKey === 'rules/behind-quiet');
    expect(quietHit?.scoreTrace.hopPath).toEqual([seed.unitId, quiet.unitId, behindQuiet.unitId]);
  });

  it('caps expansion at two hops whatever the setting says', async () => {
    const h = buildRetrievalHarness();
    h.settings.set('retrieval.graphHops', 2);
    const a = indexUnit('rules/a');
    const b = indexUnit('rules/b');
    const c = indexUnit('rules/c');
    const d = indexUnit('rules/d');
    h.index.lexicalUnits = [a];
    h.index.edges = [relationEdge(a, b), relationEdge(b, c), relationEdge(c, d)];
    expect([...keys(await retrieve(h))].sort()).toEqual(['rules/a', 'rules/b', 'rules/c']);
  });

  it('skips graph expansion when retrieval.graphHops is zero', async () => {
    const h = buildRetrievalHarness();
    h.settings.set('retrieval.graphHops', 0);
    const a = indexUnit('rules/a');
    h.index.lexicalUnits = [a];
    h.index.edges = [relationEdge(a, indexUnit('rules/b'))];
    expect(keys(await retrieve(h))).toEqual(['rules/a']);
    expect(h.index.calls.relations).toBe(0);
  });

  it('excludes a two-hop neighbour that fails the classification filter', async () => {
    const h = buildRetrievalHarness();
    const seed = indexUnit('rules/seed');
    const near = indexUnit('rules/near');
    const hidden = indexUnit('rules/hidden', { classification: 'restricted' });
    h.index.lexicalUnits = [seed];
    h.index.edges = [relationEdge(seed, near), relationEdge(near, hidden)];
    const result = await retrieve(h);
    expect(keys(result)).toEqual(['rules/seed', 'rules/near']);
    expect(h.index.lastRelationFilters?.classificationCeiling).toBe('internal');
  });

  it('excludes a neighbour from another workspace that no link permits', async () => {
    const h = buildRetrievalHarness();
    const seed = indexUnit('rules/seed');
    const foreign = indexUnit('rules/foreign', { workspaceId: OTHER_WORKSPACE });
    h.index.lexicalUnits = [seed];
    h.index.edges = [relationEdge(seed, foreign)];
    expect(keys(await retrieve(h))).toEqual(['rules/seed']);
  });

  it('labels a neighbour reached over a contradicts edge', async () => {
    const h = buildRetrievalHarness();
    const seed = indexUnit('rules/seed');
    const rival = indexUnit('rules/rival');
    const friend = indexUnit('rules/friend');
    h.index.lexicalUnits = [seed];
    h.index.edges = [relationEdge(seed, rival, 'contradicts'), relationEdge(seed, friend)];
    const result = await retrieve(h);
    const byKey = new Map(result.hits.map((hit) => [hit.unitKey, hit]));
    expect(byKey.get('rules/rival')?.contradictsLabel).toBe(true);
    expect(byKey.get('rules/friend')?.contradictsLabel).toBe(false);
    expect(byKey.get('rules/seed')?.contradictsLabel).toBe(false);
  });

  it('fails retrieval as unavailable when the relation read fails', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    h.index.failing.add('relations');
    const result = await h.retrieval.retrieve(h.ctx(), QUERY);
    expect(!result.ok && result.error.code).toBe('unavailable');
  });

  it('carries the flags and the successor pointer of a unit', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/a', {
        machineOnly: true,
        disputed: true,
        stale: true,
        successor: { key: 'rules/b', revision: 2 },
      }),
    ];
    const hit = (await retrieve(h)).hits[0];
    expect(hit).toMatchObject({
      machineOnly: true,
      disputed: true,
      stale: true,
      successor: { key: 'rules/b', revision: 2 },
    });
  });
});

describe('RetrievalService trace', () => {
  it('records every score trace field on every hit', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/a', {
        activityFactor: 1.4,
        anchoredCommitCount28d: 3,
        confidenceMethod: 'owner',
        calibrationVersion: 4,
        originBrain: 'brain-x',
      }),
    ];
    const trace = (await retrieve(h)).hits[0]?.scoreTrace;
    expect(trace).toBeDefined();
    expect(Object.keys(trace ?? {}).sort()).toEqual(
      [
        'activityFactor',
        'anchoredCommitCount28d',
        'calibrationVersion',
        'confidenceMethod',
        'filtersPassed',
        'fusedScore',
        'hopPath',
        'originBrain',
        'rerankScore',
        'ranks',
      ].sort(),
    );
    expect(trace).toMatchObject({
      ranks: { lexical: 1, structural: null, vector: null },
      activityFactor: 1.4,
      anchoredCommitCount28d: 3,
      confidenceMethod: 'owner',
      calibrationVersion: 4,
      originBrain: 'brain-x',
      rerankScore: null,
      hopPath: [],
    });
    expect(trace?.filtersPassed).toEqual([
      'workspace',
      'classification',
      'accepted',
      'watermark',
      'as_of',
    ]);
    expect(trace?.fusedScore).toBeGreaterThan(0.05);
  });
});

describe('RetrievalService cache', () => {
  it('serves the second identical call from the cache', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const first = await retrieve(h);
    const second = await retrieve(h);
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(h.index.calls.lexical).toBe(1);
    expect(keys(second)).toEqual(['rules/a']);
  });

  it('misses when the visibility epoch advances without a new watermark', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h, { ...QUERY, watermark: 3 });
    h.index.epoch += 1;
    const second = await retrieve(h, { ...QUERY, watermark: 3 });
    expect(second.cacheHit).toBe(false);
  });

  it('keeps a pinned watermark but always reads the current epoch', async () => {
    const h = buildRetrievalHarness();
    h.index.watermark = 9;
    const pinned = await retrieve(h, { ...QUERY, watermark: 4 });
    expect(pinned.watermark).toBe(4);
    expect(h.index.calls.currentWatermark).toBe(0);
    expect(h.index.calls.currentEpoch).toBe(1);
    const unpinned = await retrieve(h);
    expect(unpinned.watermark).toBe(9);
  });

  it('misses for a different watermark and a different scope list', async () => {
    const h = buildRetrievalHarness();
    await retrieve(h, { ...QUERY, watermark: 1 });
    expect((await retrieve(h, { ...QUERY, watermark: 2 })).cacheHit).toBe(false);
    expect((await retrieve(h, { ...QUERY, watermark: 2, scopes: ['billing'] })).cacheHit).toBe(
      false,
    );
  });

  it('misses on the next call after ku.revised', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h);
    await h.retrieval.onUnitRevised(revisedEvent(h, []));
    expect((await retrieve(h)).cacheHit).toBe(false);
  });

  it('misses on the next call after changeset.published', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    await retrieve(h);
    await h.retrieval.onChangesetPublished(publishedEvent(h));
    expect(h.cache.invalidations).toEqual([[`${TEST_WORKSPACE_ID}:*`]]);
    expect((await retrieve(h)).cacheHit).toBe(false);
  });

  it('invalidates only entries that share a scope with the event', async () => {
    const h = buildRetrievalHarness();
    await retrieve(h, { ...QUERY, scopes: ['billing'] });
    await retrieve(h, { ...QUERY, scopes: ['shipping'] });
    await h.retrieval.onUnitRevised(revisedEvent(h, ['billing']));
    expect((await retrieve(h, { ...QUERY, scopes: ['billing'] })).cacheHit).toBe(false);
    expect((await retrieve(h, { ...QUERY, scopes: ['shipping'] })).cacheHit).toBe(true);
  });

  it('invalidates every workspace entry when a published changeset names no scopes', async () => {
    const h = buildRetrievalHarness();
    await retrieve(h, { ...QUERY, scopes: ['billing'] });
    await retrieve(h, { ...QUERY, scopes: ['shipping'] });
    await h.retrieval.onChangesetPublished(publishedEvent(h));
    expect((await retrieve(h, { ...QUERY, scopes: ['billing'] })).cacheHit).toBe(false);
    expect((await retrieve(h, { ...QUERY, scopes: ['shipping'] })).cacheHit).toBe(false);
  });

  it('uses the scopes a published changeset names', async () => {
    const h = buildRetrievalHarness();
    await h.retrieval.onChangesetPublished(publishedEvent(h, ['billing']));
    expect(h.cache.invalidations).toEqual([[`${TEST_WORKSPACE_ID}:billing`]]);
  });

  it('succeeds when the cache write fails and logs the failure', async () => {
    const h = buildRetrievalHarness();
    h.cache.failPut = true;
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const result = await retrieve(h);
    expect(keys(result)).toEqual(['rules/a']);
    expect(h.logger.entries.some((entry) => entry.level === 'warn')).toBe(true);
  });

  it('retrieves again when the cache read fails', async () => {
    const h = buildRetrievalHarness();
    h.cache.failGet = true;
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const result = await retrieve(h);
    expect(result.cacheHit).toBe(false);
    expect(keys(result)).toEqual(['rules/a']);
  });
});

describe('RetrievalService explicit arms', () => {
  const lexicalOnly = {
    structural: false,
    semantic: false,
    graphHops: 0,
    rerank: false,
    ppr: null,
  } as const;

  it('runs only the requested channels and never touches the cache', async () => {
    const h = buildRetrievalHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const result = value(await h.retrieval.retrieveWithArms(h.ctx(), QUERY, lexicalOnly));
    expect(keys(result)).toEqual(['rules/a']);
    expect(h.index.calls.structural).toBe(0);
    expect(h.index.calls.semantic).toBe(0);
    expect(h.cache.gets).toBe(0);
    expect(h.cache.puts).toBe(0);
  });

  it('refuses a personalised PageRank arm while retrieval.ppr is off', async () => {
    const h = buildRetrievalHarness();
    const result = await h.retrieval.retrieveWithArms(h.ctx(), QUERY, {
      ...lexicalOnly,
      ppr: { damping: 0.5 },
    });
    expect(!result.ok && result.error.code).toBe('toggle_off');
  });

  it('ranks neighbours by personalised PageRank while retrieval.ppr is on', async () => {
    const h = buildRetrievalHarness({ 'retrieval.ppr': 'on' });
    const seed = indexUnit('rules/seed');
    const near = indexUnit('rules/near');
    const far = indexUnit('rules/far');
    h.index.lexicalUnits = [seed];
    h.index.edges = [relationEdge(seed, near), relationEdge(near, far)];
    const result = value(
      await h.retrieval.retrieveWithArms(h.ctx(), QUERY, { ...lexicalOnly, ppr: { damping: 0.5 } }),
    );
    expect(keys(result)).toEqual(['rules/seed', 'rules/near', 'rules/far']);
    expect(result.hits[2]?.scoreTrace.hopPath).toEqual([seed.unitId, near.unitId, far.unitId]);
  });

  it('never runs personalised PageRank in production retrieval', () => {
    const h = buildRetrievalHarness({ 'retrieval.ppr': 'on' });
    expect(h.retrieval.productionArms().ppr).toBeNull();
  });
});
