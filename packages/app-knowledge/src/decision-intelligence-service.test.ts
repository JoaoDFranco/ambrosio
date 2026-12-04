// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { BadgeInput } from '@ambrosio/domain-knowledge';
import { describe, expect, it } from 'vitest';

import {
  DECISION_MAX_HOPS,
  DEFAULT_TRACE_HOPS,
  DecisionIntelligenceService,
  PRECEDENT_TOP_K,
  fuseReciprocalRanks,
} from './decision-intelligence-service';
import {
  BrainState,
  FixedDecisionReadPolicy,
  InMemoryBadgeInputs,
  InMemoryDecisionGraph,
  InMemoryUnitRepository,
  MutableClock,
  RecordingDerivedPipeline,
  seedAcceptedUnit,
  sequentialIds,
  testContext,
} from './testing';

const ctx = testContext();

function build() {
  const unitOfWork = new InMemoryUnitOfWork();
  const deps: AppDeps = {
    clock: new MutableClock(),
    ids: sequentialIds(),
    uow: unitOfWork,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const graph = new InMemoryDecisionGraph();
  const pipeline = new RecordingDerivedPipeline();
  const badges = new InMemoryBadgeInputs();
  const state = new BrainState();
  const units = new InMemoryUnitRepository(state);
  const readPolicy = new FixedDecisionReadPolicy();
  const service = new DecisionIntelligenceService(deps, {
    graph,
    pipeline,
    badges,
    unitReader: units,
    readPolicy,
  });
  return { service, graph, pipeline, badges, state, unitOfWork, readPolicy };
}

function edge(from: string, to: string) {
  return {
    fromUnitId: from,
    toUnitId: to,
    causalKind: 'CAUSED' as const,
    rationale: 'because',
    evidenceId: 'evidence-1',
  };
}

function inTx<T>(h: ReturnType<typeof build>, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return h.unitOfWork.run(fn);
}

function origins(...keys: string[]) {
  return keys.map((originKey) => ({ originKey, synthetic: false, withdrawn: false }));
}

describe('DecisionIntelligenceService edges', () => {
  it('rejects an edge that closes a cycle with the path', async () => {
    const h = build();
    h.graph.addEdge('a', 'b');
    h.graph.addEdge('b', 'c');
    const result = await inTx(h, (tx) => h.service.acceptEdge(ctx, tx, edge('c', 'a')));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details).toMatchObject({ reason: 'causal_cycle_detected' });
    }
    expect(h.graph.edges).toHaveLength(2);
  });

  it('rejects a self-loop', async () => {
    const h = build();
    const result = await inTx(h, (tx) => h.service.acceptEdge(ctx, tx, edge('a', 'a')));
    expect(result.ok).toBe(false);
  });

  it('rejects an edge without a rationale as a validation failure', async () => {
    const h = build();
    const result = await inTx(h, (tx) =>
      h.service.acceptEdge(ctx, tx, { ...edge('a', 'b'), rationale: ' ' }),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('stores an acyclic edge after locking both endpoints in sorted order', async () => {
    const h = build();
    const result = await inTx(h, (tx) => h.service.acceptEdge(ctx, tx, edge('z', 'b')));
    expect(result.ok).toBe(true);
    expect(h.graph.locks).toEqual([['b', 'z']]);
    expect(h.graph.edges).toHaveLength(1);
  });
});

describe('DecisionIntelligenceService trace', () => {
  it('clamps the hop limit to the supported range', async () => {
    const h = build();
    await h.service.trace(ctx, { unitKey: 'a', impact: false, maxHops: 99 });
    await h.service.trace(ctx, { unitKey: 'a', impact: false, maxHops: 0 });
    expect(h.graph.queries.map((q) => q.maxHops)).toEqual([DECISION_MAX_HOPS, 1]);
  });

  it('reads with the ceiling and watermark of the read policy and defaults to ten hops', async () => {
    const h = build();
    h.readPolicy.ceiling = 'confidential';
    h.readPolicy.watermark = 'wm-1';
    await h.service.trace(ctx, { unitKey: 'a', impact: false });
    expect(DEFAULT_TRACE_HOPS).toBe(DECISION_MAX_HOPS);
    expect(h.graph.queries).toEqual([
      { unitKey: 'a', maxHops: DECISION_MAX_HOPS, ceiling: 'confidential', watermark: 'wm-1' },
    ]);
  });

  it('does not return a restricted node in the middle of a chain', async () => {
    const h = build();
    h.graph.addEdge('a', 'b');
    h.graph.addEdge('b', 'c');
    h.graph.classifications.set('b', 'restricted');
    const result = await h.service.trace(ctx, { unitKey: 'c', impact: false });
    expect(result.ok && result.value.nodes).toEqual([]);
  });

  it('traces downstream for an impact request', async () => {
    const h = build();
    h.graph.addEdge('a', 'b');
    const result = await h.service.trace(ctx, { unitKey: 'a', impact: true });
    expect(result.ok && result.value.nodes.map((n) => n.unitKey)).toEqual(['b']);
  });
});

describe('DecisionIntelligenceService precedents', () => {
  it('returns the top five fused candidates', async () => {
    const h = build();
    h.graph.lexical = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'];
    h.graph.vector = ['u7', 'u6', 'u5', 'u4', 'u3', 'u2', 'u1'];
    const result = await h.service.precedents(ctx, { scenario: 'migrate the queue' });
    expect(result.ok && result.value).toHaveLength(PRECEDENT_TOP_K);
  });

  it('scores plain reciprocal rank fusion without a primary bonus', () => {
    const fused = fuseReciprocalRanks(['a', 'b', 'c'], ['b', 'd']);
    expect(fused.map((p) => p.unitId)).toEqual(['b', 'a', 'd', 'c']);
    expect(fused[0]?.fusedScore).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(fused[1]?.fusedScore).toBeCloseTo(1 / 61, 12);
    expect(fused[2]?.fusedScore).toBeCloseTo(1 / 62, 12);
    expect(fused[3]?.fusedScore).toBeCloseTo(1 / 63, 12);
    expect(fused[0]?.ranks).toEqual({ lexical: 2, vector: 1 });
  });

  it('works without any vector candidates', async () => {
    const h = build();
    h.graph.lexical = ['u1', 'u2'];
    const result = await h.service.precedents(ctx, { scenario: 'migrate the queue' });
    expect(result.ok && result.value.map((p) => p.unitId)).toEqual(['u1', 'u2']);
  });

  it('rejects an empty scenario', async () => {
    const h = build();
    const result = await h.service.precedents(ctx, { scenario: '  ' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('DecisionIntelligenceService retraction cascade', () => {
  function seedChain(h: ReturnType<typeof build>, ids: readonly string[]): void {
    for (const id of ids) {
      seedAcceptedUnit(h.state, { id, key: `unit/${id}` });
    }
  }

  it('withdraws a whole chain without other support and proposes each once', async () => {
    const h = build();
    seedChain(h, ['ua', 'ub', 'uc']);
    h.graph.retraction = {
      dependants: new Map([
        ['ua', ['ub']],
        ['ub', ['uc']],
      ]),
      originsByUnit: new Map([
        ['ua', origins('s')],
        ['ub', origins('s')],
        ['uc', origins('s')],
      ]),
      withdrawnOriginKeys: ['s'],
    };
    const result = await inTx(h, (tx) =>
      h.service.applyRetractionCascade(ctx, tx, {
        withdrawnSourceIds: ['src'],
        seedUnitIds: ['ua'],
        alreadyProposed: [],
      }),
    );
    expect(result).toEqual({
      ok: true,
      value: { withdrawn: ['ua', 'ub', 'uc'], flaggedForReview: [] },
    });
    expect(h.graph.marked.map((m) => m.unitIds)).toEqual([['ua', 'ub', 'uc']]);
    expect(h.pipeline.staged).toHaveLength(3);
    for (const entry of h.pipeline.staged) {
      expect(entry.proposal.flags).toEqual(['[UPSTREAM SUPPORT WITHDRAWN]']);
    }
  });

  it('flags a unit with an independent origin instead of withdrawing it', async () => {
    const h = build();
    seedChain(h, ['ua', 'ub', 'uc']);
    h.graph.retraction = {
      dependants: new Map([
        ['ua', ['ub']],
        ['ub', ['uc']],
      ]),
      originsByUnit: new Map([
        ['ua', origins('s')],
        ['ub', origins('s', 's2')],
        ['uc', origins('s')],
      ]),
      withdrawnOriginKeys: [],
    };
    h.graph.originKeysBySource.set('src', ['s']);
    const result = await inTx(h, (tx) =>
      h.service.applyRetractionCascade(ctx, tx, {
        withdrawnSourceIds: ['src'],
        seedUnitIds: ['ua'],
        alreadyProposed: [],
      }),
    );
    expect(result).toEqual({ ok: true, value: { withdrawn: ['ua'], flaggedForReview: ['ub'] } });
    expect(h.graph.dependantsRequests).toEqual([
      { seedUnitIds: ['ua'], withdrawnSourceIds: ['src'] },
    ]);
  });

  it('does not propose again for a unit the caller already proposed', async () => {
    const h = build();
    seedChain(h, ['ua', 'ub']);
    h.graph.retraction = {
      dependants: new Map([['ua', ['ub']]]),
      originsByUnit: new Map([
        ['ua', origins('s')],
        ['ub', origins('s')],
      ]),
      withdrawnOriginKeys: ['s'],
    };
    await inTx(h, (tx) =>
      h.service.apply(tx, ctx, {
        withdrawnSourceIds: ['src'],
        seedUnitIds: ['ua'],
        alreadyProposed: ['ua'],
      }),
    );
    expect(h.pipeline.staged).toHaveLength(1);
    expect(h.pipeline.staged[0]?.proposal.target.unitId).toBe('ub');
  });

  it('counts a synthetic-only origin as no support', async () => {
    const h = build();
    seedChain(h, ['ua']);
    h.graph.retraction = {
      dependants: new Map(),
      originsByUnit: new Map([['ua', [{ originKey: 'x', synthetic: true, withdrawn: false }]]]),
      withdrawnOriginKeys: [],
    };
    const result = await inTx(h, (tx) =>
      h.service.applyRetractionCascade(ctx, tx, {
        withdrawnSourceIds: ['src'],
        seedUnitIds: ['ua'],
        alreadyProposed: [],
      }),
    );
    expect(result.ok && result.value.withdrawn).toEqual(['ua']);
  });
});

it('fails the cascade when a withdrawn unit no longer exists', async () => {
  const h = build();
  h.graph.retraction = {
    dependants: new Map(),
    originsByUnit: new Map([['ghost', origins('s')]]),
    withdrawnOriginKeys: [],
  };
  h.graph.originKeysBySource.set('src', ['s']);
  const result = await inTx(h, (tx) =>
    h.service.applyRetractionCascade(ctx, tx, {
      withdrawnSourceIds: ['src'],
      seedUnitIds: ['ghost'],
      alreadyProposed: [],
    }),
  );
  expect(!result.ok && result.error.code).toBe('not_found');
});

describe('DecisionIntelligenceService badges', () => {
  const base: BadgeInput = {
    reviewState: 'accepted',
    upstreamWithdrawn: false,
    verifiedOrigins: [],
    passingDeterministicCheckAtHead: false,
    ownerLockedT1: false,
  };

  it('covers the four badge tiers', async () => {
    const h = build();
    h.badges.inputs.set('quarantine', { ...base, upstreamWithdrawn: true });
    h.badges.inputs.set('gold', { ...base, passingDeterministicCheckAtHead: true });
    h.badges.inputs.set('silver', {
      ...base,
      verifiedOrigins: [
        { originKey: 'a', authorityClass: 'human', synthetic: false },
        { originKey: 'b', authorityClass: 'system', synthetic: false },
      ],
    });
    h.badges.inputs.set('bronze', {
      ...base,
      verifiedOrigins: [{ originKey: 'a', authorityClass: 'human', synthetic: false }],
    });
    const tiers: string[] = [];
    for (const id of ['quarantine', 'gold', 'silver', 'bronze']) {
      const result = await h.service.badgeFor(ctx, id);
      tiers.push(result.ok ? result.value : 'error');
    }
    expect(tiers).toEqual(['Quarantine', 'Gold', 'Silver', 'Bronze']);
  });

  it('returns not found for an unknown unit', async () => {
    const h = build();
    const result = await h.service.badgeFor(ctx, 'missing');
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});
