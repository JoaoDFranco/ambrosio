// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { expandGraph, type GraphEdge } from './damped-graph-expansion';
import { buildHardFilters, type FilterableUnit } from './query-shaper-v2';

const spec = buildHardFilters({
  workspaceId: 'ws',
  brainScopes: [],
  classificationCeiling: 'internal',
  watermark: 1,
  asOf: { iso: '2026-06-01T00:00:00.000Z', precision: 'instant' },
});

function unitFor(id: string, overrides: Partial<FilterableUnit> = {}): FilterableUnit {
  return {
    id,
    workspaceId: 'ws',
    brainScope: 'personal',
    effectiveClassification: 'internal',
    status: 'accepted',
    flags: [],
    changeset: null,
    validFrom: null,
    validTo: null,
    ...overrides,
  };
}

function run(options: {
  edges: Record<string, GraphEdge[]>;
  degrees?: Record<string, number>;
  restricted?: string[];
  maxHops?: 0 | 1 | 2;
  seeds?: { id: string; score: number }[];
}): ReturnType<typeof expandGraph> {
  return expandGraph({
    seeds: options.seeds ?? [{ id: 'a', score: 1 }],
    edges: (id) => options.edges[id] ?? [],
    degree: (id) => options.degrees?.[id] ?? 1,
    unit: (id) =>
      unitFor(
        id,
        options.restricted?.includes(id) ? { effectiveClassification: 'restricted' } : {},
      ),
    spec,
    maxHops: options.maxHops ?? 2,
  });
}

describe('expandGraph', () => {
  it('damps a high-degree node much more than a low-degree node', () => {
    const edges = { a: [{ to: 'b', kind: 'supports' as const }] };
    const low = run({ edges, degrees: { a: 2 } })[0]?.score ?? 0;
    const high = run({ edges, degrees: { a: 200 } })[0]?.score ?? 0;
    expect(low).toBeCloseTo(1 / Math.log(3));
    expect(high).toBeCloseTo(1 / Math.log(201));
    expect(high).toBeLessThan(low / 4);
  });

  it('keeps at most ten neighbours per node, highest weight first', () => {
    const many: GraphEdge[] = Array.from({ length: 12 }, (_, i) => ({
      to: `n${String(i).padStart(2, '0')}`,
      kind: 'cites' as const,
    }));
    many.push({ to: 'z', kind: 'contradicts' });
    const out = run({ edges: { a: many }, maxHops: 1 });
    expect(out).toHaveLength(10);
    expect(out.some((n) => n.id === 'z')).toBe(true);
    expect(out.some((n) => n.id === 'n09')).toBe(false);
  });

  it('excludes restricted neighbours and restricted seeds', () => {
    const edges = {
      a: [
        { to: 'b', kind: 'supports' as const },
        { to: 'r', kind: 'supports' as const },
      ],
      r: [{ to: 'c', kind: 'supports' as const }],
    };
    expect(run({ edges, restricted: ['r'] }).map((n) => n.id)).toEqual(['b']);
    expect(run({ edges, restricted: ['a'] })).toEqual([]);
  });

  it('labels neighbours reached through a contradicts edge', () => {
    const out = run({
      edges: {
        a: [
          { to: 'b', kind: 'contradicts' },
          { to: 'c', kind: 'supports' },
        ],
      },
      maxHops: 1,
    });
    expect(out.find((n) => n.id === 'b')?.viaContradicts).toBe(true);
    expect(out.find((n) => n.id === 'c')?.viaContradicts).toBe(false);
  });

  it('honours the hop limit', () => {
    const edges = {
      a: [{ to: 'b', kind: 'supports' as const }],
      b: [{ to: 'c', kind: 'supports' as const }],
      c: [{ to: 'd', kind: 'supports' as const }],
    };
    expect(run({ edges, maxHops: 0 })).toEqual([]);
    expect(run({ edges, maxHops: 1 }).map((n) => n.id)).toEqual(['b']);
    const two = run({ edges, maxHops: 2 });
    expect(two.map((n) => n.id).sort()).toEqual(['b', 'c']);
    expect(two.find((n) => n.id === 'c')?.hopPath).toEqual(['a', 'b', 'c']);
  });

  it('terminates on cycles and never returns a seed', () => {
    const edges = {
      a: [{ to: 'b', kind: 'supports' as const }],
      b: [{ to: 'a', kind: 'supports' as const }],
    };
    expect(run({ edges }).map((n) => n.id)).toEqual(['b']);
  });
});
