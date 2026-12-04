// SPDX-License-Identifier: Apache-2.0
import { estimateTokens } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  leidenCommunities,
  protectSpans,
  protectSpansDetailed,
  type CommunityGraph,
  type LeidenOptions,
} from './entity-triplet-chunker-and-leiden';

describe('protectSpans', () => {
  it('keeps a triplet intact across 1200-token cuts', () => {
    const triplet = 'Payments service -> depends on -> ledger database';
    const before = 'x'.repeat(4780);
    const text = `${before}${triplet}${'y'.repeat(4000)}`;
    const span = {
      start: before.length,
      end: before.length + triplet.length,
      kind: 'triplet',
    } as const;
    const cut = before.length + 10;
    const cuts = protectSpans(text, [span], [cut, 4800 * 2]);
    expect(cuts).toContain(span.end);
    expect(cuts).not.toContain(cut);
    for (const c of cuts) {
      expect(c <= span.start || c >= span.end).toBe(true);
    }
    expect(estimateTokens(text.slice(0, 4800))).toBe(1200);
  });

  it('moves a cut to the span start and reports an oversized span', () => {
    const text = 'a'.repeat(100) + 'b'.repeat(8000) + 'c'.repeat(100);
    const span = { start: 100, end: 8100, kind: 'ast_symbol' } as const;
    const result = protectSpansDetailed(text, [span], [4000], 1200);
    expect(result.cuts).toEqual([100]);
    expect(result.oversized).toEqual([span]);
  });

  it('leaves cuts outside spans alone and drops duplicates', () => {
    const text = 'z'.repeat(50);
    const span = { start: 10, end: 20, kind: 'sql_column_def' } as const;
    expect(protectSpans(text, [span], [30, 5, 15, 20, 30])).toEqual([5, 20, 30]);
  });
});

describe('leidenCommunities', () => {
  const clique = (names: readonly string[]): CommunityGraph['edges'] =>
    names.flatMap((a, i) => names.slice(i + 1).map((b) => ({ a, b, w: 1 })));
  const left = ['a1', 'a2', 'a3', 'a4'];
  const right = ['b1', 'b2', 'b3', 'b4'];
  const graph: CommunityGraph = {
    nodes: [...left, ...right],
    edges: [...clique(left), ...clique(right), { a: 'a1', b: 'b1', w: 1 }],
  };
  const opts: LeidenOptions = { seed: 7, resolution: 1, quality: 'modularity', maxIterations: 20 };

  it('splits two cliques joined by one edge into two communities', () => {
    expect(leidenCommunities(graph, opts)).toEqual([left, right]);
  });

  it('gives the same output for the same seed and graph', () => {
    expect(leidenCommunities(graph, opts)).toEqual(leidenCommunities(graph, opts));
  });

  it('returns a valid partition for any seed', () => {
    for (const seed of [1, 2, 3, 99, 12345]) {
      const parts = leidenCommunities(graph, { ...opts, seed });
      expect(parts.flat().sort()).toEqual([...left, ...right]);
    }
  });

  it('also separates cliques under the constant Potts model', () => {
    const parts = leidenCommunities(graph, { ...opts, quality: 'cpm', resolution: 0.4 });
    expect(parts).toEqual([left, right]);
  });

  it('keeps isolated nodes as singletons and handles an empty graph', () => {
    expect(leidenCommunities({ nodes: ['x', 'y'], edges: [] }, opts)).toEqual([['x'], ['y']]);
    expect(leidenCommunities({ nodes: [], edges: [] }, opts)).toEqual([]);
  });
});
