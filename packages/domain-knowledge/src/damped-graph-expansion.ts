// SPDX-License-Identifier: Apache-2.0
// Breadth-first graph expansion from filtered seeds with degree damping and the same hard
// filters for neighbours as for seeds.

import { passesHardFilters, type FilterableUnit, type HardFilterSpec } from './query-shaper-v2';
import type { RelationKind } from './relations';

export const MAX_NEIGHBOURS_PER_NODE = 10;

// Default chosen: edges that carry a decision or a conflict are followed before background links.
export const EDGE_WEIGHTS: Readonly<Record<RelationKind, number>> = {
  contradicts: 1.0,
  supersedes: 0.95,
  depends_on: 0.9,
  refines: 0.85,
  implements: 0.8,
  applies_to: 0.75,
  part_of: 0.7,
  supports: 0.65,
  example_of: 0.6,
  cites: 0.5,
};

export type GraphEdge = { readonly to: string; readonly kind: RelationKind };

export type ExpansionInput = {
  readonly seeds: readonly { readonly id: string; readonly score: number }[];
  readonly edges: (id: string) => readonly GraphEdge[];
  readonly degree: (id: string) => number;
  readonly unit: (id: string) => FilterableUnit | null;
  readonly spec: HardFilterSpec;
  readonly maxHops: 0 | 1 | 2;
};

export type ExpandedNode = {
  readonly id: string;
  readonly score: number;
  readonly hopPath: readonly string[];
  readonly viaContradicts: boolean;
};

type Frontier = { readonly id: string; readonly score: number; readonly path: readonly string[] };

function passes(id: string, input: ExpansionInput): boolean {
  const unit = input.unit(id);
  return unit !== null && passesHardFilters(unit, input.spec);
}

function topNeighbours(edges: readonly GraphEdge[]): readonly GraphEdge[] {
  const best = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const current = best.get(edge.to);
    if (current === undefined || EDGE_WEIGHTS[edge.kind] > EDGE_WEIGHTS[current.kind]) {
      best.set(edge.to, edge);
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        EDGE_WEIGHTS[b.kind] - EDGE_WEIGHTS[a.kind] || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0),
    )
    .slice(0, MAX_NEIGHBOURS_PER_NODE);
}

/** Returns neighbours reached within `maxHops`, excluding the seeds themselves. */
export function expandGraph(input: ExpansionInput): readonly ExpandedNode[] {
  if (input.maxHops === 0) {
    return [];
  }
  const visited = new Set<string>();
  let frontier: Frontier[] = [];
  const seeds = [...input.seeds].sort(
    (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const seed of seeds) {
    if (!visited.has(seed.id) && passes(seed.id, input)) {
      visited.add(seed.id);
      frontier.push({ id: seed.id, score: seed.score, path: [seed.id] });
    }
  }
  const found: ExpandedNode[] = [];
  for (let hop = 0; hop < input.maxHops; hop += 1) {
    const next: Frontier[] = [];
    for (const node of frontier) {
      const damping = 1 / Math.log(1 + Math.max(1, input.degree(node.id)));
      const eligible = input
        .edges(node.id)
        .filter((edge) => !visited.has(edge.to) && passes(edge.to, input));
      for (const edge of topNeighbours(eligible)) {
        visited.add(edge.to);
        const path = [...node.path, edge.to];
        const score = node.score * damping;
        next.push({ id: edge.to, score, path });
        found.push({
          id: edge.to,
          score,
          hopPath: path,
          viaContradicts: edge.kind === 'contradicts',
        });
      }
    }
    frontier = next;
  }
  return found.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
