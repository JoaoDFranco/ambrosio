// SPDX-License-Identifier: Apache-2.0
import { err, ok, type Result } from '@ambrosio/kernel';

/** Default chosen: readable node labels in the graph viewport */
export const NODE_WIDTH = 160;

/** Default chosen: single-line node body plus status row */
export const NODE_HEIGHT = 48;

/** Default chosen: separation between dependency layers on the x axis */
export const LAYER_GAP = 48;

/** Default chosen: stacked nodes within the same layer */
export const NODE_GAP = 16;

/** Default chosen: separation between repository lanes on the y axis */
export const LANE_GAP = 56;

/** Default chosen: alternating barycenter sweeps for crossing reduction */
export const CROSSING_SWEEPS = 4;

export type DagNodeInput = {
  readonly id: string;
  readonly lane?: string;
};

export type DagEdgeInput = {
  readonly from: string;
  readonly to: string;
  readonly kind?: string;
};

export type LayoutOptions = {
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  readonly layerGap?: number;
  readonly nodeGap?: number;
  readonly laneGap?: number;
};

export type DagLayoutNode = {
  readonly id: string;
  readonly layer: number;
  readonly order: number;
  readonly lane?: string;
  readonly x: number;
  readonly y: number;
};

export type DagLayoutEdge = {
  readonly from: string;
  readonly to: string;
  readonly kind?: string;
  readonly points: readonly { readonly x: number; readonly y: number }[];
};

export type DagLayout = {
  readonly nodes: readonly DagLayoutNode[];
  readonly edges: readonly DagLayoutEdge[];
  readonly width: number;
  readonly height: number;
  readonly layerCount: number;
};

type LayoutError = {
  readonly code: 'validation_failed';
  readonly message: string;
  readonly details?: { readonly cycle?: readonly string[] };
};

type InternalNode = {
  readonly id: string;
  readonly lane?: string;
  layer: number;
  order: number;
  readonly virtual?: boolean;
};

function virtualNodeId(from: string, to: string, layer: number): string {
  return `__dummy__:${from}:${to}:${layer}`;
}

function isVirtualNodeId(id: string): boolean {
  return id.startsWith('__dummy__:');
}

type ResolvedOptions = {
  readonly nodeWidth: number;
  readonly nodeHeight: number;
  readonly layerGap: number;
  readonly nodeGap: number;
  readonly laneGap: number;
};

export function layoutDag(
  input: {
    readonly nodes: readonly DagNodeInput[];
    readonly edges: readonly DagEdgeInput[];
    readonly lanes?: readonly string[];
  },
  options?: LayoutOptions,
): Result<DagLayout, LayoutError> {
  const resolved = resolveOptions(options);
  const nodeIds = new Set(input.nodes.map((node) => node.id));

  for (const edge of input.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      return err({
        code: 'validation_failed',
        message: 'Edge references an unknown node',
      });
    }
  }

  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const id of nodeIds) {
    preds.set(id, []);
    succs.set(id, []);
  }
  for (const edge of input.edges) {
    preds.get(edge.to)?.push(edge.from);
    succs.get(edge.from)?.push(edge.to);
  }

  const cycle = findCycle(nodeIds, succs);
  if (cycle) {
    return err({
      code: 'validation_failed',
      message: 'Graph contains a cycle',
      details: { cycle },
    });
  }

  const layers = assignLayers(nodeIds, preds);
  const laneById = new Map(input.nodes.map((node) => [node.id, node.lane]));
  const internal: InternalNode[] = [...nodeIds]
    .sort((a, b) => a.localeCompare(b, 'en'))
    .map((id) => ({
      id,
      lane: laneById.get(id),
      layer: layers.get(id) ?? 0,
      order: 0,
    }));

  const expanded = expandLongEdges(internal, input.edges);
  assignInitialOrder(expanded.nodes, input.lanes);
  reduceCrossings(expanded.nodes, expanded.edges, input.lanes);

  const positionedAll = assignCoordinates(expanded.nodes, input.lanes, resolved);
  const positioned = positionedAll.filter((node) => !isVirtualNodeId(node.id));
  const positionedById = new Map(positionedAll.map((node) => [node.id, node]));
  const layoutEdges = buildEdgeGeometry(positionedById, input.edges, resolved);

  const layerCount = Math.max(0, ...positioned.map((node) => node.layer)) + 1;
  const maxX = Math.max(...positioned.map((node) => node.x), 0) + resolved.nodeWidth;
  const edgePointYs = layoutEdges.flatMap((edge) => edge.points.map((point) => point.y));
  const maxY =
    Math.max(...positioned.map((node) => node.y), ...edgePointYs, 0) + resolved.nodeHeight;

  return ok({
    nodes: positioned,
    edges: layoutEdges,
    width: maxX,
    height: maxY,
    layerCount,
  });
}

export function longestChain(
  layout: DagLayout,
  isOpenEdge?: (edge: DagLayoutEdge) => boolean,
): readonly string[] {
  const open = isOpenEdge ?? ((): boolean => true);
  const outgoing = new Map<string, DagLayoutEdge[]>();
  const hasIncoming = new Set<string>();
  for (const edge of layout.edges) {
    if (!open(edge)) {
      continue;
    }
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
    hasIncoming.add(edge.to);
  }

  const startNodes = layout.nodes
    .filter((node) => !hasIncoming.has(node.id))
    .map((node) => node.id)
    .sort((a, b) => a.localeCompare(b, 'en'));

  const roots =
    startNodes.length > 0
      ? startNodes
      : [...layout.nodes.map((node) => node.id)].sort((a, b) => a.localeCompare(b, 'en'));

  let best: readonly string[] = [];

  const walk = (nodeId: string, path: readonly string[], onPath: Set<string>): void => {
    if (onPath.has(nodeId)) {
      return;
    }
    const nextPath = [...path, nodeId];
    const edges = (outgoing.get(nodeId) ?? []).sort((a, b) => a.to.localeCompare(b.to, 'en'));
    if (edges.length === 0) {
      if (
        nextPath.length > best.length ||
        (nextPath.length === best.length && chainLess(nextPath, best))
      ) {
        best = nextPath;
      }
      return;
    }
    const nextOnPath = new Set(onPath);
    nextOnPath.add(nodeId);
    for (const edge of edges) {
      walk(edge.to, nextPath, nextOnPath);
    }
  };

  for (const root of roots) {
    walk(root, [], new Set());
  }

  if (best.length < 2) {
    return [];
  }

  return best;
}

function chainLess(a: readonly string[], b: readonly string[]): boolean {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    const cmp = (a[i] ?? '').localeCompare(b[i] ?? '', 'en');
    if (cmp !== 0) {
      return cmp < 0;
    }
  }
  return a.length < b.length;
}

function resolveOptions(options?: LayoutOptions): ResolvedOptions {
  return {
    nodeWidth: options?.nodeWidth ?? NODE_WIDTH,
    nodeHeight: options?.nodeHeight ?? NODE_HEIGHT,
    layerGap: options?.layerGap ?? LAYER_GAP,
    nodeGap: options?.nodeGap ?? NODE_GAP,
    laneGap: options?.laneGap ?? LANE_GAP,
  };
}

function findCycle(nodeIds: Set<string>, succs: Map<string, string[]>): readonly string[] | null {
  const color = new Map<string, 'white' | 'gray' | 'black'>();
  for (const id of nodeIds) {
    color.set(id, 'white');
  }

  const stack: string[] = [];
  let found: readonly string[] | null = null;

  const dfs = (nodeId: string): void => {
    color.set(nodeId, 'gray');
    stack.push(nodeId);
    for (const next of (succs.get(nodeId) ?? []).sort((a, b) => a.localeCompare(b, 'en'))) {
      const nextColor = color.get(next);
      if (nextColor === 'gray') {
        const start = stack.indexOf(next);
        found = [...stack.slice(start), next];
        return;
      }
      if (nextColor === 'white') {
        dfs(next);
        if (found) {
          return;
        }
      }
    }
    stack.pop();
    color.set(nodeId, 'black');
  };

  for (const id of [...nodeIds].sort((a, b) => a.localeCompare(b, 'en'))) {
    if (color.get(id) === 'white') {
      dfs(id);
      if (found) {
        break;
      }
    }
  }
  return found;
}

function expandLongEdges(
  nodes: InternalNode[],
  edges: readonly DagEdgeInput[],
): { readonly nodes: InternalNode[]; readonly edges: DagEdgeInput[] } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const expandedNodes = [...nodes];
  const expandedEdges: DagEdgeInput[] = [];

  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to || to.layer - from.layer <= 1) {
      expandedEdges.push(edge);
      continue;
    }

    let previous = edge.from;
    for (let layer = from.layer + 1; layer < to.layer; layer += 1) {
      const dummyId = virtualNodeId(edge.from, edge.to, layer);
      if (!byId.has(dummyId)) {
        const dummy: InternalNode = {
          id: dummyId,
          lane: from.lane,
          layer,
          order: 0,
          virtual: true,
        };
        byId.set(dummyId, dummy);
        expandedNodes.push(dummy);
      }
      expandedEdges.push({ from: previous, to: dummyId, kind: edge.kind });
      previous = dummyId;
    }
    expandedEdges.push({ from: previous, to: edge.to, kind: edge.kind });
  }

  return { nodes: expandedNodes, edges: expandedEdges };
}

function assignLayers(nodeIds: Set<string>, preds: Map<string, string[]>): Map<string, number> {
  const layers = new Map<string, number>();

  const layerOf = (id: string): number => {
    const cached = layers.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const predecessors = preds.get(id) ?? [];
    if (predecessors.length === 0) {
      layers.set(id, 0);
      return 0;
    }
    let maxPred = 0;
    for (const pred of predecessors) {
      maxPred = Math.max(maxPred, layerOf(pred));
    }
    const value = maxPred + 1;
    layers.set(id, value);
    return value;
  };

  for (const id of [...nodeIds].sort((a, b) => a.localeCompare(b, 'en'))) {
    layerOf(id);
  }
  return layers;
}

function assignInitialOrder(nodes: InternalNode[], lanes?: readonly string[]): void {
  const maxLayer = Math.max(...nodes.map((node) => node.layer));
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const layerNodes = nodes.filter((node) => node.layer === layer);
    if (lanes && lanes.length > 0) {
      for (const lane of lanes) {
        const laneNodes = layerNodes
          .filter((node) => node.lane === lane)
          .sort((a, b) => a.id.localeCompare(b.id, 'en'));
        laneNodes.forEach((node, index) => {
          node.order = index;
        });
      }
      const unassigned = layerNodes
        .filter((node) => !node.lane || !lanes.includes(node.lane))
        .sort((a, b) => a.id.localeCompare(b.id, 'en'));
      unassigned.forEach((node, index) => {
        node.order = index;
      });
    } else {
      const sorted = [...layerNodes].sort((a, b) => a.id.localeCompare(b.id, 'en'));
      sorted.forEach((node, index) => {
        node.order = index;
      });
    }
  }
}

function reduceCrossings(
  nodes: InternalNode[],
  edges: readonly DagEdgeInput[],
  lanes?: readonly string[],
): void {
  const maxLayer = Math.max(...nodes.map((node) => node.layer));
  for (let sweep = 0; sweep < CROSSING_SWEEPS; sweep += 1) {
    const downward = sweep % 2 === 0;
    if (downward) {
      for (let layer = 1; layer <= maxLayer; layer += 1) {
        reorderLayer(nodes, edges, layer, lanes, 'pred');
      }
    } else {
      for (let layer = maxLayer - 1; layer >= 0; layer -= 1) {
        reorderLayer(nodes, edges, layer, lanes, 'succ');
      }
    }
  }
}

function reorderLayer(
  nodes: InternalNode[],
  edges: readonly DagEdgeInput[],
  layer: number,
  lanes: readonly string[] | undefined,
  direction: 'pred' | 'succ',
): void {
  const layerNodes = nodes.filter((node) => node.layer === layer);
  if (layerNodes.length === 0) {
    return;
  }

  const groups =
    lanes && lanes.length > 0
      ? groupNodesByLane(layerNodes, lanes)
      : new Map<string, InternalNode[]>([['', layerNodes]]);

  for (const group of groups.values()) {
    const scored = group.map((node) => ({
      node,
      score: barycenter(node, nodes, edges, direction),
    }));
    scored.sort((a, b) => {
      if (a.score === b.score) {
        return a.node.id.localeCompare(b.node.id, 'en');
      }
      return a.score - b.score;
    });
    scored.forEach((entry, index) => {
      entry.node.order = index;
    });
  }
}

function groupNodesByLane(
  nodes: InternalNode[],
  lanes: readonly string[],
): Map<string, InternalNode[]> {
  const groups = new Map<string, InternalNode[]>();
  for (const lane of lanes) {
    groups.set(lane, []);
  }
  groups.set('', []);
  for (const node of nodes) {
    const key = node.lane && lanes.includes(node.lane) ? node.lane : '';
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  return groups;
}

function barycenter(
  node: InternalNode,
  nodes: InternalNode[],
  edges: readonly DagEdgeInput[],
  direction: 'pred' | 'succ',
): number {
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const neighborIds =
    direction === 'pred'
      ? edges.filter((edge) => edge.to === node.id).map((edge) => edge.from)
      : edges.filter((edge) => edge.from === node.id).map((edge) => edge.to);

  const neighbors = neighborIds
    .map((id) => byId.get(id))
    .filter((entry): entry is InternalNode => entry !== undefined)
    .filter((entry) =>
      direction === 'pred' ? entry.layer === node.layer - 1 : entry.layer === node.layer + 1,
    );

  if (neighbors.length === 0) {
    return node.order;
  }
  const sum = neighbors.reduce((total, entry) => total + entry.order, 0);
  return sum / neighbors.length;
}

function assignCoordinates(
  nodes: InternalNode[],
  lanes: readonly string[] | undefined,
  options: ResolvedOptions,
): DagLayoutNode[] {
  const laneTops = computeLaneTops(nodes, lanes, options);

  return nodes.map((node) => {
    const x = node.layer * (options.nodeWidth + options.layerGap);
    let y: number;
    if (lanes && lanes.length > 0 && node.lane && laneTops.has(node.lane)) {
      y = (laneTops.get(node.lane) ?? 0) + node.order * (options.nodeHeight + options.nodeGap);
    } else if (lanes && lanes.length > 0) {
      const unassignedTop = laneTops.get('') ?? 0;
      y = unassignedTop + node.order * (options.nodeHeight + options.nodeGap);
    } else {
      y = node.order * (options.nodeHeight + options.nodeGap);
    }
    return {
      id: node.id,
      layer: node.layer,
      order: node.order,
      lane: node.lane,
      x,
      y,
    };
  });
}

function computeLaneTops(
  nodes: InternalNode[],
  lanes: readonly string[] | undefined,
  options: ResolvedOptions,
): Map<string, number> {
  const tops = new Map<string, number>();
  if (!lanes || lanes.length === 0) {
    return tops;
  }

  const maxLayer = Math.max(0, ...nodes.map((node) => node.layer));
  const laneKeys = [...lanes, ''];

  let cursor = 0;
  for (const lane of laneKeys) {
    tops.set(lane, cursor);
    let maxStack = 1;
    for (let layer = 0; layer <= maxLayer; layer += 1) {
      const count = nodes.filter((node) => {
        if (node.layer !== layer) {
          return false;
        }
        if (lane === '') {
          return !node.lane || !lanes.includes(node.lane);
        }
        return node.lane === lane;
      }).length;
      maxStack = Math.max(maxStack, count);
    }
    cursor += maxStack * (options.nodeHeight + options.nodeGap);
    if (maxStack > 0) {
      cursor -= options.nodeGap;
    }
    if (lane !== laneKeys[laneKeys.length - 1]) {
      cursor += options.laneGap;
    }
  }

  return tops;
}

function buildEdgeGeometry(
  nodes: Map<string, DagLayoutNode>,
  edges: readonly DagEdgeInput[],
  options: ResolvedOptions,
): DagLayoutEdge[] {
  return edges.map((edge) => {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) {
      return {
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        points: [],
      };
    }

    const start = {
      x: from.x + options.nodeWidth,
      y: from.y + options.nodeHeight / 2,
    };
    const end = {
      x: to.x,
      y: to.y + options.nodeHeight / 2,
    };

    const points: { x: number; y: number }[] = [start];
    if (to.layer - from.layer > 1) {
      for (let layer = from.layer + 1; layer < to.layer; layer += 1) {
        const dummy = nodes.get(virtualNodeId(edge.from, edge.to, layer));
        if (dummy) {
          points.push({
            x: dummy.x + options.nodeWidth / 2,
            y: dummy.y + options.nodeHeight / 2,
          });
        } else {
          const x = layer * (options.nodeWidth + options.layerGap) + options.nodeWidth / 2;
          points.push({ x, y: start.y });
        }
      }
    }
    points.push(end);

    return {
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      points,
    };
  });
}
