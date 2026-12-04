// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import {
  addDependency,
  criticalPath,
  emptyGraph,
  inferStackedEdges,
  layerGraph,
  nextActions,
  type PrGraph,
} from './graph';

describe('addDependency', () => {
  it('rejects cycles while accepting cross-repository edges', () => {
    let graph: PrGraph = emptyGraph();
    const cross = addDependency(graph, {
      from: 'acme/frontend#2',
      kind: 'merge_after',
      source: 'human',
      status: 'open',
      toPr: 'acme/backend#9',
    });
    expect(isOk(cross)).toBe(true);
    if (isOk(cross)) {
      graph = cross.value;
    }
    const first = addDependency(graph, {
      from: 'acme/a#1',
      kind: 'merge_after',
      source: 'human',
      status: 'open',
      toPr: 'acme/b#2',
    });
    expect(isOk(first)).toBe(true);
    if (!isOk(first)) {
      return;
    }
    graph = first.value;
    const second = addDependency(graph, {
      from: 'acme/b#2',
      kind: 'merge_after',
      source: 'human',
      status: 'open',
      toPr: 'acme/a#1',
    });
    expect(isErr(second)).toBe(true);
  });

  it('allows ships_with edges without cycle validation', () => {
    const graph: PrGraph = {
      nodes: [
        { kind: 'pr', ref: 'acme/a#1' },
        { kind: 'pr', ref: 'acme/b#2' },
      ],
      edges: [
        {
          from: 'acme/a#1',
          kind: 'merge_after',
          source: 'human',
          status: 'open',
          toPr: 'acme/b#2',
        },
      ],
    };
    const result = addDependency(graph, {
      from: 'acme/b#2',
      kind: 'ships_with',
      source: 'human',
      status: 'open',
      toPr: 'acme/a#1',
    });
    expect(isOk(result)).toBe(true);
  });
});

describe('graph views', () => {
  it('infers stacked edges from base and head refs', () => {
    const edges = inferStackedEdges([
      {
        ref: 'acme/monolith#1',
        repo: 'acme/monolith',
        number: 1,
        state: 'OPEN',
        baseRef: 'main',
        headRef: 'stack/one',
      },
      {
        ref: 'acme/monolith#2',
        repo: 'acme/monolith',
        number: 2,
        state: 'OPEN',
        baseRef: 'stack/one',
        headRef: 'stack/two',
      },
    ]);
    expect(edges).toEqual([
      {
        from: 'acme/monolith#2',
        kind: 'stacked_on',
        source: 'inferred',
        status: 'open',
        toPr: 'acme/monolith#1',
      },
    ]);
  });

  it('returns deterministic layers, lanes, critical path and next actions', () => {
    const graph: PrGraph = {
      nodes: [
        { kind: 'pr', ref: 'acme/monolith#1' },
        { kind: 'pr', ref: 'acme/monolith#2' },
        { kind: 'pr', ref: 'acme/monolith#3' },
      ],
      edges: [
        {
          from: 'acme/monolith#2',
          kind: 'stacked_on',
          source: 'inferred',
          status: 'open',
          toPr: 'acme/monolith#1',
        },
        {
          from: 'acme/monolith#3',
          kind: 'deploy_after',
          source: 'body_marker',
          status: 'open',
          toPr: 'acme/monolith#45',
          environment: 'prod',
        },
      ],
    };
    const layered = layerGraph(graph);
    expect(layered.layers[0]).toEqual(['acme/monolith#2', 'acme/monolith#3']);
    expect(layered.layers[1]).toEqual(['acme/monolith#1']);
    expect(layered.lanes['acme/monolith']).toEqual([
      'acme/monolith#1',
      'acme/monolith#2',
      'acme/monolith#3',
    ]);
    expect(criticalPath(graph)).toEqual(['acme/monolith#2', 'acme/monolith#1']);
    expect(nextActions(graph)).toEqual(['rebase #2 after #1 merges', 'wait for the deploy of #45']);
  });
});
