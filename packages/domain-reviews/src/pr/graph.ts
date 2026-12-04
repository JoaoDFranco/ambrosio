// SPDX-License-Identifier: Apache-2.0
// PR dependency graph: cycles, layering and next actions.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  PR_DEPENDENCY_KINDS,
  PR_DEPENDENCY_SOURCES,
  PR_DEPENDENCY_STATUSES,
  type PrDependencyKind,
  type PrDependencySource,
  type PrDependencyStatus,
} from '@ambrosio/schemas';

export const PR_EDGE_KINDS = PR_DEPENDENCY_KINDS;
export type PrEdgeKind = PrDependencyKind;

export const PR_EDGE_SOURCES = PR_DEPENDENCY_SOURCES;
export type PrEdgeSource = PrDependencySource;

export const PR_EDGE_STATUSES = PR_DEPENDENCY_STATUSES;
export type PrEdgeStatus = PrDependencyStatus;

export type PrGraphNode =
  { readonly kind: 'pr'; readonly ref: string } | { readonly kind: 'gate'; readonly gate: string };

export type PrGraphEdge = {
  readonly from: string;
  readonly kind: PrEdgeKind;
  readonly source: PrEdgeSource;
  readonly status: PrEdgeStatus;
  readonly toPr?: string;
  readonly gate?: string;
  readonly environment?: string;
};

export type PrGraph = {
  readonly nodes: readonly PrGraphNode[];
  readonly edges: readonly PrGraphEdge[];
};

export type PrBranchSnapshot = {
  readonly ref: string;
  readonly repo: string;
  readonly number: number;
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly baseRef: string;
  readonly headRef: string;
};

export type LayeredGraph = {
  readonly layers: readonly (readonly string[])[];
  readonly lanes: Readonly<Record<string, readonly string[]>>;
};

const ORDERING_EDGE_KINDS: ReadonlySet<PrEdgeKind> = new Set([
  'stacked_on',
  'merge_after',
  'deploy_after',
]);

function nodeKey(node: PrGraphNode): string {
  return node.kind === 'pr' ? node.ref : `gate:${node.gate}`;
}

function ensureNode(nodes: PrGraphNode[], ref: string | undefined, gate: string | undefined): void {
  if (ref !== undefined) {
    if (!nodes.some((node) => node.kind === 'pr' && node.ref === ref)) {
      nodes.push({ kind: 'pr', ref });
    }
  }
  if (gate !== undefined) {
    if (!nodes.some((node) => node.kind === 'gate' && node.gate === gate)) {
      nodes.push({ kind: 'gate', gate });
    }
  }
}

function edgeTarget(edge: PrGraphEdge): string {
  if (edge.toPr !== undefined) {
    return edge.toPr;
  }
  if (edge.gate !== undefined) {
    return `gate:${edge.gate}`;
  }
  return '';
}

function orderingEdges(edges: readonly PrGraphEdge[]): readonly PrGraphEdge[] {
  return edges.filter((edge) => edge.status !== 'dismissed' && ORDERING_EDGE_KINDS.has(edge.kind));
}

function buildAdjacency(edges: readonly PrGraphEdge[]): Map<string, string[]> {
  const adjacency = new Map<string, string[]>();
  for (const edge of orderingEdges(edges)) {
    const target = edgeTarget(edge);
    if (target.length === 0) {
      continue;
    }
    const list = adjacency.get(edge.from) ?? [];
    list.push(target);
    adjacency.set(edge.from, list);
  }
  return adjacency;
}

function findPath(
  from: string,
  to: string,
  adjacency: Map<string, string[]>,
): readonly string[] | null {
  const queue: string[] = [from];
  const parent = new Map<string, string | null>();
  parent.set(from, null);
  while (queue.length > 0) {
    const node = queue.shift();
    if (node === undefined) {
      break;
    }
    if (node === to) {
      const path: string[] = [];
      let current: string | null = node;
      while (current !== null) {
        path.unshift(current);
        current = parent.get(current) ?? null;
      }
      return path;
    }
    for (const next of adjacency.get(node) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, node);
        queue.push(next);
      }
    }
  }
  return null;
}

function wouldCreateCycle(
  edges: readonly PrGraphEdge[],
  candidate: PrGraphEdge,
): readonly string[] | null {
  if (candidate.status === 'dismissed' || !ORDERING_EDGE_KINDS.has(candidate.kind)) {
    return null;
  }
  const target = edgeTarget(candidate);
  if (target.length === 0) {
    return null;
  }
  const adjacency = buildAdjacency(edges);
  const list = adjacency.get(candidate.from) ?? [];
  list.push(target);
  adjacency.set(candidate.from, list);
  const path = findPath(target, candidate.from, adjacency);
  if (path !== null) {
    return path;
  }
  return null;
}

export function addDependency(graph: PrGraph, edge: PrGraphEdge): Result<PrGraph> {
  if (edge.toPr === undefined && edge.gate === undefined) {
    return err(appError('validation_failed', 'dependency edge requires a target PR or gate'));
  }
  // Default chosen: ships_with edges do not participate in cycle detection.
  const cycle = wouldCreateCycle(graph.edges, edge);
  if (cycle !== null && cycle.length > 0) {
    return err(
      appError('validation_failed', 'dependency would create a cycle', {
        cycle: [...cycle],
      }),
    );
  }
  const nodes = [...graph.nodes];
  ensureNode(nodes, edge.from, undefined);
  ensureNode(nodes, edge.toPr, edge.gate);
  return ok({
    nodes,
    edges: [...graph.edges, edge],
  });
}

export function inferStackedEdges(prs: readonly PrBranchSnapshot[]): readonly PrGraphEdge[] {
  const openByRepo = new Map<string, PrBranchSnapshot[]>();
  for (const pr of prs) {
    if (pr.state !== 'OPEN') {
      continue;
    }
    const list = openByRepo.get(pr.repo) ?? [];
    list.push(pr);
    openByRepo.set(pr.repo, list);
  }
  const edges: PrGraphEdge[] = [];
  for (const pr of prs) {
    if (pr.state !== 'OPEN') {
      continue;
    }
    const candidates = openByRepo.get(pr.repo) ?? [];
    for (const other of candidates) {
      if (other.ref === pr.ref) {
        continue;
      }
      if (pr.baseRef === other.headRef) {
        edges.push({
          from: pr.ref,
          kind: 'stacked_on',
          source: 'inferred',
          status: 'open',
          toPr: other.ref,
        });
      }
    }
  }
  return edges;
}

export function layerGraph(graph: PrGraph): LayeredGraph {
  const prRefs = graph.nodes
    .filter((node): node is Extract<PrGraphNode, { kind: 'pr' }> => node.kind === 'pr')
    .map((node) => node.ref);
  const nodes = new Set(prRefs);
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const ref of nodes) {
    inDegree.set(ref, 0);
    outgoing.set(ref, []);
  }
  for (const edge of orderingEdges(graph.edges)) {
    if (edge.toPr === undefined || !nodes.has(edge.from) || !nodes.has(edge.toPr)) {
      continue;
    }
    inDegree.set(edge.toPr, (inDegree.get(edge.toPr) ?? 0) + 1);
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge.toPr);
    outgoing.set(edge.from, list);
  }
  const layers: string[][] = [];
  let frontier = [...nodes].filter((ref) => (inDegree.get(ref) ?? 0) === 0).sort();
  const assigned = new Set<string>();
  while (frontier.length > 0) {
    layers.push(frontier);
    for (const ref of frontier) {
      assigned.add(ref);
    }
    const nextFrontier: string[] = [];
    for (const ref of frontier) {
      for (const target of outgoing.get(ref) ?? []) {
        const nextDegree = (inDegree.get(target) ?? 0) - 1;
        inDegree.set(target, nextDegree);
        if (nextDegree === 0 && !assigned.has(target)) {
          nextFrontier.push(target);
        }
      }
    }
    frontier = nextFrontier.sort();
  }
  const lanes: Record<string, string[]> = {};
  for (const ref of prRefs) {
    const repo = ref.split('#')[0] ?? ref;
    const lane = lanes[repo] ?? [];
    lane.push(ref);
    lanes[repo] = lane;
  }
  for (const repo of Object.keys(lanes)) {
    lanes[repo]?.sort((left, right) => {
      const leftNum = Number.parseInt(left.split('#')[1] ?? '0', 10);
      const rightNum = Number.parseInt(right.split('#')[1] ?? '0', 10);
      return leftNum - rightNum;
    });
  }
  return { layers, lanes };
}

function prNumber(ref: string): number {
  return Number.parseInt(ref.split('#')[1] ?? '0', 10);
}

export function criticalPath(graph: PrGraph): readonly string[] {
  const edges = orderingEdges(graph.edges).filter(
    (edge) => edge.status === 'open' && edge.toPr !== undefined,
  );
  const nodes = new Set<string>();
  for (const edge of edges) {
    nodes.add(edge.from);
    if (edge.toPr !== undefined) {
      nodes.add(edge.toPr);
    }
  }
  const outgoing = new Map<string, string[]>();
  for (const ref of nodes) {
    outgoing.set(ref, []);
  }
  for (const edge of edges) {
    if (edge.toPr === undefined) {
      continue;
    }
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge.toPr);
    outgoing.set(edge.from, list);
  }
  for (const ref of outgoing.keys()) {
    outgoing.set(
      ref,
      [...(outgoing.get(ref) ?? [])].sort((left, right) => prNumber(left) - prNumber(right)),
    );
  }

  let best: string[] = [];
  const visit = (ref: string, path: string[]): void => {
    const nextPath = [...path, ref];
    const next = outgoing.get(ref) ?? [];
    if (next.length === 0) {
      if (nextPath.length > best.length) {
        best = nextPath;
      }
      return;
    }
    for (const target of next) {
      if (!nextPath.includes(target)) {
        visit(target, nextPath);
      }
    }
  };

  const starts = [...nodes]
    .filter((ref) => !edges.some((edge) => edge.toPr === ref))
    .sort((left, right) => prNumber(left) - prNumber(right));
  for (const start of starts) {
    visit(start, []);
  }
  return best;
}

export function nextActions(graph: PrGraph): readonly string[] {
  const actions: string[] = [];
  const openEdges = graph.edges
    .filter((edge) => edge.status === 'open')
    .sort((left, right) => {
      const fromCompare = left.from.localeCompare(right.from);
      if (fromCompare !== 0) {
        return fromCompare;
      }
      const kindCompare = left.kind.localeCompare(right.kind);
      if (kindCompare !== 0) {
        return kindCompare;
      }
      const leftTarget = edgeTarget(left);
      const rightTarget = edgeTarget(right);
      return leftTarget.localeCompare(rightTarget);
    });

  for (const edge of openEdges) {
    const fromNumber = prNumber(edge.from);
    if (edge.kind === 'stacked_on' && edge.toPr !== undefined) {
      const toNumber = prNumber(edge.toPr);
      actions.push(`rebase #${fromNumber} after #${toNumber} merges`);
    } else if (edge.kind === 'merge_after' && edge.toPr !== undefined) {
      const toNumber = prNumber(edge.toPr);
      actions.push(`wait for #${toNumber} to merge before #${fromNumber}`);
    } else if (edge.kind === 'deploy_after') {
      if (edge.toPr !== undefined) {
        const toNumber = prNumber(edge.toPr);
        actions.push(`wait for the deploy of #${toNumber}`);
      } else if (edge.gate !== undefined) {
        actions.push(`wait for gate ${edge.gate}`);
      }
    }
  }
  return actions;
}

export function emptyGraph(): PrGraph {
  return { nodes: [], edges: [] };
}

export function mergeGraphNode(graph: PrGraph, extra: PrGraphNode): PrGraph {
  const key = nodeKey(extra);
  if (graph.nodes.some((node) => nodeKey(node) === key)) {
    return graph;
  }
  return { ...graph, nodes: [...graph.nodes, extra] };
}
