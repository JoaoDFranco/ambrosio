// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { ContextManifestV2Schema, validate } from '@ambrosio/schemas';

import {
  changeLines,
  compileContextPack,
  packUseAlert,
  packUseRatio,
  type ChangeRecord,
  type CompileContextPackInput,
  type PackUnit,
} from './context-pack-compiler-v2';
import type { ShapedQuery } from './query-shaper-v2';
import type { ScoreTrace } from './rrf-and-rerank-v2';

const shaped: ShapedQuery = {
  cacheKey: 'k',
  lex: ['retry policy'],
  vec: ['retry policy'],
  concepts: ['attempts', 'policy', 'retry', 'timeout', 'backoff'],
  asOf: { iso: '2026-06-01T00:00:00.000Z', precision: 'instant', source: 'clock' },
};

function unit(
  ref: string,
  tokens: number,
  concepts: string[],
  extra: Partial<PackUnit> = {},
): PackUnit {
  return {
    ref,
    tokens,
    reason: 'ranked',
    concepts,
    flags: [],
    successor: null,
    originBrain: null,
    ...extra,
  };
}

function input(overrides: Partial<CompileContextPackInput> = {}): CompileContextPackInput {
  return {
    stepId: 'step',
    workItemId: 'wi',
    budgetTokens: 1000,
    maxUnits: 20,
    coverageThreshold: 0.6,
    policyBundle: { ref: 'policy', tokens: 100 },
    t1: [{ ref: 'p1', tokens: 50 }],
    scopeDescriptions: [
      { prefix: 'src', ref: 'scope-src', tokens: 10 },
      { prefix: 'src/billing', ref: 'scope-billing', tokens: 10 },
    ],
    coveredPrefixes: ['src/billing/ledger', 'src/billing/invoice'],
    changes: [],
    units: [unit('u1', 20, ['retry', 'policy', 'attempts'])],
    anchorMismatches: new Set<string>(),
    shaped,
    watermark: 7,
    baseCommit: null,
    brainsMounted: ['team:core', 'personal'],
    ...overrides,
  };
}

function compiled(overrides: Partial<CompileContextPackInput> = {}) {
  const result = compileContextPack(input(overrides));
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('compileContextPack', () => {
  it('orders policy, principles, scope descriptions then units and passes schema validation', () => {
    const { manifest } = compiled();
    expect(manifest.items.map((i) => i.type)).toEqual(['policy', 't1', 'scope', 'unit']);
    expect(validate(ContextManifestV2Schema, manifest).ok).toBe(true);
    expect(manifest.usedTokens).toBe(100 + 50 + 10 + 20);
  });

  it('includes one most specific scope description per prefix', () => {
    const { manifest } = compiled();
    expect(manifest.items.filter((i) => i.type === 'scope').map((i) => i.ref)).toEqual([
      'scope-billing',
    ]);
  });

  it('fails when policy and principles alone exceed the budget', () => {
    const result = compileContextPack(input({ budgetTokens: 120 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('budget_exceeded');
    }
  });

  it('keeps principles inside their own budget and drops overflow', () => {
    const { manifest } = compiled({
      t1: [
        { ref: 'p1', tokens: 900 },
        { ref: 'p2', tokens: 200 },
      ],
      budgetTokens: 5000,
    });
    expect(manifest.items.filter((i) => i.type === 't1').map((i) => i.ref)).toEqual(['p1']);
  });

  it('stops at maxUnits and at the token budget', () => {
    const units = [unit('a', 10, []), unit('b', 10, []), unit('c', 10, [])];
    expect(
      compiled({ units, maxUnits: 2 }).manifest.items.filter((i) => i.type === 'unit'),
    ).toHaveLength(2);
    const tight = compiled({ units, budgetTokens: 100 + 50 + 10 + 15 });
    expect(tight.manifest.items.filter((i) => i.type === 'unit')).toHaveLength(1);
  });

  it('renders at most ten change lines in a stable order', () => {
    const changes: ChangeRecord[] = Array.from({ length: 14 }, (_, i) => ({
      kind: 'accepted',
      key: `k${String(i).padStart(2, '0')}`,
      revision: 1,
    }));
    const first = compiled({ changes });
    expect(first.manifest.changesSinceLastRun).toHaveLength(10);
    const second = compiled({ changes: [...changes].reverse() });
    expect(second.manifest).toEqual(first.manifest);
    expect(second.manifest.hash).toBe(first.manifest.hash);
  });

  it('points a superseded unit at one successor', () => {
    const { manifest } = compiled({
      units: [unit('old', 5, [], { successor: { key: 'new', revision: 3 } })],
    });
    expect(manifest.items.at(-1)?.reason).toContain('superseded-by new@r3');
  });

  it('labels federated units and anchor mismatches without touching other units', () => {
    const { manifest } = compiled({
      units: [
        unit('fed', 5, [], { originBrain: 'team:core' }),
        unit('drift', 5, []),
        unit('plain', 5, []),
      ],
      anchorMismatches: new Set(['drift']),
    });
    const flags = (ref: string): readonly string[] =>
      manifest.items.find((i) => i.ref === ref)?.flags ?? [];
    expect(flags('fed')).toEqual(['[BRAIN: team:core]']);
    expect(flags('drift')).toEqual(['[CHANGED SINCE CHECK]']);
    expect(flags('plain')).toEqual([]);
  });

  it('reports a gap at coverage 0.59 and none at 0.60', () => {
    const wide: ShapedQuery = {
      ...shaped,
      concepts: Array.from({ length: 100 }, (_, i) => `c${String(i).padStart(3, '0')}`),
    };
    const matching = (count: number): PackUnit => unit('u', 10, wide.concepts.slice(0, count));
    const below = compiled({ shaped: wide, units: [matching(59)] });
    expect(below.manifest.coverage.ratio).toBe(0.59);
    expect(below.manifest.coverage.missingConcepts).toHaveLength(41);
    expect(below.manifest.coverage.gapInstruction).toBe(
      'Ask or state this gap; do not guess.',
    );
    expect(below.questionUnits).toHaveLength(41);
    const at = compiled({ shaped: wide, units: [matching(60)] });
    expect(at.manifest.coverage.ratio).toBe(0.6);
    expect(at.manifest.coverage.missingConcepts).toEqual([]);
    expect(at.questionUnits).toEqual([]);
  });

  it('treats a query without concepts as fully covered', () => {
    expect(compiled({ shaped: { ...shaped, concepts: [] } }).manifest.coverage.ratio).toBe(1);
  });

  it('matches writer and reviewer packs on shared blocks at one watermark', () => {
    const trace: ScoreTrace = {
      ranks: { lexical: 1, structural: null, vector: 2 },
      fusedScore: 0.1,
      rerankScore: null,
      hopPath: [],
      filtersPassed: ['workspace'],
      activityFactor: 1,
      anchoredCommitCount28d: 0,
      confidenceMethod: 'owner',
      calibrationVersion: 1,
      originBrain: 'personal',
    };
    const units = [unit('u1', 5, ['retry'], { scoreTrace: trace })];
    const changes = [{ kind: 'accepted' as const, key: 'policy', revision: 3 }];
    const writer = compiled({ units, stepId: 'writer-step', changes, coveredPrefixes: ['team:'] });
    const reviewer = compiled({
      units,
      stepId: 'reviewer-step',
      changes,
      coveredPrefixes: ['other:'],
    });
    expect(writer.manifest.changesetWatermark).toBe(reviewer.manifest.changesetWatermark);
    expect(writer.manifest.changesSinceLastRun).toEqual(reviewer.manifest.changesSinceLastRun);
    const sharedKinds = new Set(['policy', 't1']);
    const writerCore = writer.manifest.items.filter((item) => sharedKinds.has(item.type));
    const reviewerCore = reviewer.manifest.items.filter((item) => sharedKinds.has(item.type));
    expect(reviewerCore).toEqual(writerCore);
    expect(writer.manifest.stepId).not.toBe(reviewer.manifest.stepId);
    expect(validate(ContextManifestV2Schema, writer.manifest).ok).toBe(true);
    expect(compiled({ units, watermark: 8 }).manifest.changesSinceLastRun).not.toEqual(
      writer.manifest.changesSinceLastRun,
    );
  });
});

describe('changeLines', () => {
  it('uses the verb grammar and sorts by kind then key', () => {
    expect(
      changeLines([
        { kind: 'contradicted', key: 'b', revision: 2, otherKey: 'c', otherRevision: 4 },
        { kind: 'superseded', key: 'a', revision: 1, otherKey: 'z', otherRevision: 9 },
        { kind: 'deprecated', key: 'd', revision: 3 },
        { kind: 'accepted', key: 'e', revision: 5 },
      ]),
    ).toEqual([
      'e@r5 accepted',
      'd@r3 deprecated',
      'a@r1 superseded-by z@r9',
      'b@r2 contradicted-by c@r4',
    ]);
  });
});

describe('packUseRatio and packUseAlert', () => {
  it('computes the cited share of packed units', () => {
    expect(packUseRatio(['a', 'x'], ['a', 'b', 'c', 'd'])).toBe(0.25);
    expect(packUseRatio(['a'], [])).toBe(0);
  });

  it('alerts only when the recent median drops by more than 0.10', () => {
    expect(packUseAlert([0.5, 0.5, 0.6, 0.5, 0.5, 0.4, 0.5], 0.7)).toBe(true);
    expect(packUseAlert([0.6, 0.6, 0.6], 0.7)).toBe(false);
    expect(packUseAlert([], 0.7)).toBe(false);
  });
});
