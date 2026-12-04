// SPDX-License-Identifier: Apache-2.0
import { isErr, isOk } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  CROSSING_SWEEPS,
  layoutDag,
  longestChain,
  type DagEdgeInput,
  type DagNodeInput,
} from './layout-dag.js';

describe('layoutDag longest-path layering', () => {
  it('puts s3 in layer 2 when s3 depends on s1 and s2 and s2 depends on s1', () => {
    const nodes: DagNodeInput[] = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
    const edges: DagEdgeInput[] = [
      { from: 's1', to: 's2' },
      { from: 's1', to: 's3' },
      { from: 's2', to: 's3' },
    ];

    const result = layoutDag({ nodes, edges });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const byId = new Map(result.value.nodes.map((node) => [node.id, node]));
    expect(byId.get('s1')?.layer).toBe(0);
    expect(byId.get('s2')?.layer).toBe(1);
    expect(byId.get('s3')?.layer).toBe(2);
  });
});

describe('layoutDag validation', () => {
  it('returns validation_failed with cycle node ids for a cycle', () => {
    const nodes: DagNodeInput[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges: DagEdgeInput[] = [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'a' },
    ];

    const result = layoutDag({ nodes, edges });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.cycle).toEqual(['a', 'b', 'c', 'a']);
  });

  it('rejects an edge whose endpoint is unknown', () => {
    const result = layoutDag({
      nodes: [{ id: 'a' }],
      edges: [{ from: 'a', to: 'missing' }],
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});

describe('layoutDag crossing reduction and determinism', () => {
  it('removes the crossing in a known two-layer fixture and matches on repeated runs', () => {
    const nodes: DagNodeInput[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    const edges: DagEdgeInput[] = [
      { from: 'a', to: 'd' },
      { from: 'b', to: 'c' },
    ];

    const first = layoutDag({ nodes, edges });
    const second = layoutDag({ nodes, edges });
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }

    expect(first.value.nodes).toEqual(second.value.nodes);
    expect(countCrossings(first.value)).toBe(0);
    expect(CROSSING_SWEEPS).toBeGreaterThan(0);
  });
});

describe('layoutDag long edges', () => {
  it('inserts virtual dummy nodes for edges spanning more than one layer', () => {
    const nodes: DagNodeInput[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges: DagEdgeInput[] = [
      { from: 'a', to: 'b' },
      { from: 'a', to: 'c' },
      { from: 'b', to: 'c' },
    ];

    const result = layoutDag({ nodes, edges });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }

    const longEdge = result.value.edges.find((edge) => edge.from === 'a' && edge.to === 'c');
    expect(longEdge?.points.length).toBeGreaterThan(2);
    expect(result.value.nodes.every((node) => !node.id.startsWith('__dummy__'))).toBe(true);
  });
});

describe('layoutDag lanes and longestChain', () => {
  it('keeps nodes in their repository lane and longestChain returns the critical path', () => {
    const nodes: DagNodeInput[] = [
      { id: 'acme/monolith#1', lane: 'acme/monolith' },
      { id: 'acme/monolith#2', lane: 'acme/monolith' },
      { id: 'acme/data-service#45', lane: 'acme/data-service' },
    ];
    const edges: DagEdgeInput[] = [
      { from: 'acme/monolith#1', to: 'acme/monolith#2' },
      { from: 'acme/monolith#2', to: 'acme/data-service#45' },
    ];

    const result = layoutDag({
      nodes,
      edges,
      lanes: ['acme/monolith', 'acme/data-service'],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }

    for (const node of result.value.nodes) {
      if (node.id.startsWith('acme/monolith')) {
        expect(node.lane).toBe('acme/monolith');
      }
      if (node.id.startsWith('acme/data-service')) {
        expect(node.lane).toBe('acme/data-service');
      }
    }

    const chain = longestChain(result.value);
    expect(chain).toEqual(['acme/monolith#1', 'acme/monolith#2', 'acme/data-service#45']);
  });

  it('returns an empty chain when the layout has no edges', () => {
    const result = layoutDag({
      nodes: [{ id: 'a' }, { id: 'b' }],
      edges: [],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(longestChain(result.value)).toEqual([]);
  });

  it('returns an empty chain when no edges pass isOpenEdge', () => {
    const nodes: DagNodeInput[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges: DagEdgeInput[] = [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ];
    const result = layoutDag({ nodes, edges });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(longestChain(result.value, () => false)).toEqual([]);
  });
});

function countCrossings(layout: {
  readonly nodes: readonly {
    readonly id: string;
    readonly layer: number;
    readonly order: number;
  }[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}): number {
  const position = new Map<string, { layer: number; order: number }>();
  for (const node of layout.nodes) {
    position.set(node.id, { layer: node.layer, order: node.order });
  }

  const edgeList = layout.edges
    .map((edge) => {
      const from = position.get(edge.from);
      const to = position.get(edge.to);
      if (!from || !to) {
        return null;
      }
      return { fromOrder: from.order, toOrder: to.order, fromLayer: from.layer, toLayer: to.layer };
    })
    .filter((edge): edge is NonNullable<typeof edge> => edge !== null);

  let crossings = 0;
  for (let i = 0; i < edgeList.length; i += 1) {
    for (let j = i + 1; j < edgeList.length; j += 1) {
      const a = edgeList[i];
      const b = edgeList[j];
      if (!a || !b) {
        continue;
      }
      if (a.fromLayer !== b.fromLayer || a.toLayer !== b.toLayer) {
        continue;
      }
      const aCross =
        (a.fromOrder < b.fromOrder && a.toOrder > b.toOrder) ||
        (a.fromOrder > b.fromOrder && a.toOrder < b.toOrder);
      if (aCross) {
        crossings += 1;
      }
    }
  }
  return crossings;
}
