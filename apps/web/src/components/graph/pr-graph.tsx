// SPDX-License-Identifier: Apache-2.0
import type { PrDependency, PrSnapshot } from '@ambrosio/schemas';
import { isErr } from '@ambrosio/kernel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  layoutDag,
  longestChain,
  NODE_HEIGHT,
  NODE_WIDTH,
  type DagEdgeInput,
  type DagLayout,
} from './layout-dag.js';

export type PrGraphDependency = PrDependency & { readonly from: string };

export type PrGraphProps = {
  readonly prs: readonly PrSnapshot[];
  readonly dependencies: readonly PrGraphDependency[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
};

type GraphNodeKind = 'pr' | 'gate';

type GraphNodeMeta = {
  readonly id: string;
  readonly kind: GraphNodeKind;
  readonly label: string;
  readonly snapshot?: PrSnapshot;
};

export function PrGraph(props: PrGraphProps): React.JSX.Element {
  const { prs, dependencies, selectedId, onSelect } = props;
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const nodeRefs = useRef(new Map<string, SVGGElement>());
  const visibleDependencies = useMemo(
    () => dependencies.filter((dep) => dep.status !== 'dismissed'),
    [dependencies],
  );

  const graph = useMemo(
    () => buildPrGraphInput(prs, visibleDependencies),
    [prs, visibleDependencies],
  );

  const layoutResult = useMemo(
    () =>
      layoutDag({
        nodes: graph.nodes,
        edges: graph.edges,
        lanes: graph.lanes,
      }),
    [graph],
  );
  const layout = layoutResult.ok ? layoutResult.value : null;

  const edgeByKey = useMemo(() => mapEdges(visibleDependencies), [visibleDependencies]);

  const criticalPath = useMemo(() => {
    if (!layout) {
      return new Set<string>();
    }
    const openEdgeKeys = new Set(
      visibleDependencies
        .filter((dep) => dep.status === 'open')
        .map((dep) => `${dep.from}|${edgeTarget(dep)}|${dep.kind}`),
    );
    const chain = longestChain(layout, (edge) =>
      openEdgeKeys.has(`${edge.from}|${edge.to}|${edge.kind ?? ''}`),
    );
    return new Set(chain);
  }, [layout, visibleDependencies]);

  const focusOrder = useMemo(
    () =>
      layout
        ? [...layout.nodes]
            .sort(
              (a, b) =>
                a.layer - b.layer ||
                a.y - b.y ||
                a.order - b.order ||
                a.id.localeCompare(b.id, 'en'),
            )
            .map((node) => node.id)
        : [],
    [layout],
  );

  const laneBands = useMemo(
    () => (layout ? computeLaneBands(layout, graph.lanes) : []),
    [graph.lanes, layout],
  );

  useEffect(() => {
    const tabStop = resolveTabStop(focusedId, selectedId, focusOrder);
    if (tabStop !== focusedId) {
      setFocusedId(tabStop);
    }
  }, [focusOrder, focusedId, selectedId]);

  const registerNode = useCallback((id: string, element: SVGGElement | null) => {
    if (element) {
      nodeRefs.current.set(id, element);
    } else {
      nodeRefs.current.delete(id);
    }
  }, []);

  const tabStopId = resolveTabStop(focusedId, selectedId, focusOrder);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent, nodeId: string) => {
      if (!layout) {
        return;
      }
      const edges = graph.edges;
      switch (event.key) {
        case 'ArrowRight': {
          event.preventDefault();
          const next = nextAlongEdge(nodeId, 'forward', layout, edges);
          if (next) {
            setFocusedId(next);
            nodeRefs.current.get(next)?.focus();
          }
          break;
        }
        case 'ArrowLeft': {
          event.preventDefault();
          const prev = nextAlongEdge(nodeId, 'backward', layout, edges);
          if (prev) {
            setFocusedId(prev);
            nodeRefs.current.get(prev)?.focus();
          }
          break;
        }
        case 'ArrowDown': {
          event.preventDefault();
          const next = siblingInLayer(nodeId, layout, 1);
          if (next) {
            setFocusedId(next);
            nodeRefs.current.get(next)?.focus();
          }
          break;
        }
        case 'ArrowUp': {
          event.preventDefault();
          const prev = siblingInLayer(nodeId, layout, -1);
          if (prev) {
            setFocusedId(prev);
            nodeRefs.current.get(prev)?.focus();
          }
          break;
        }
        case 'Home': {
          event.preventDefault();
          const first = focusOrder[0];
          if (first) {
            setFocusedId(first);
            nodeRefs.current.get(first)?.focus();
          }
          break;
        }
        case 'End': {
          event.preventDefault();
          const last = focusOrder[focusOrder.length - 1];
          if (last) {
            setFocusedId(last);
            nodeRefs.current.get(last)?.focus();
          }
          break;
        }
        case 'Enter':
        case ' ':
          event.preventDefault();
          onSelect(nodeId);
          break;
        case 'Escape':
          event.preventDefault();
          onSelect(null);
          break;
        default:
          break;
      }
    },
    [focusOrder, graph.edges, layout, onSelect],
  );

  if (prs.length === 0 && visibleDependencies.length === 0) {
    return (
      <div data-testid="pr-graph-empty" className="graph-viewport">
        No pull requests in this graph.
      </div>
    );
  }

  if (isErr(layoutResult)) {
    const cycle = layoutResult.error.details?.cycle?.join(' → ') ?? layoutResult.error.message;
    return (
      <div role="alert" data-testid="pr-graph-error" className="graph-viewport">
        {cycle}
      </div>
    );
  }

  if (!layout) {
    return (
      <div role="alert" data-testid="pr-graph-error" className="graph-viewport">
        Layout failed.
      </div>
    );
  }

  return (
    <div className="graph-viewport" data-testid="pr-graph">
      <svg
        role="group"
        aria-label="PR dependency graph"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
      >
        {laneBands.map((band) => (
          <g key={band.lane} data-testid={`pr-graph-lane-${band.lane}`}>
            <rect
              className="graph-lane"
              x={0}
              y={band.y}
              width={layout.width}
              height={band.height}
            />
            <text className="graph-lane-label" x={8} y={band.labelY}>
              {band.lane}
            </text>
          </g>
        ))}
        {layout.edges.map((edge) => {
          const dep = edgeByKey.get(`${edge.from}|${edge.to}|${edge.kind ?? ''}`);
          const inferred = dep?.source === 'inferred';
          const label = edge.kind ?? 'dependency';
          const mid = edgeLabelMidpoint(edge.points);
          return (
            <g key={`${edge.from}-${edge.to}-${edge.kind ?? 'edge'}`}>
              <polyline
                className="graph-edge"
                data-kind={edge.kind}
                data-inferred={inferred ? 'true' : undefined}
                data-testid={`pr-graph-edge-${edge.from}-${edge.to}-${edge.kind ?? 'edge'}`}
                points={edge.points.map((point) => `${point.x},${point.y}`).join(' ')}
              />
              <text
                x={mid.x}
                y={mid.y}
                className="graph-edge-label"
                data-inferred={inferred ? 'true' : undefined}
              >
                {inferred ? `${label} (inferred)` : label}
              </text>
            </g>
          );
        })}
        {layout.nodes.map((node) => {
          const meta = graph.meta.get(node.id);
          if (!meta) {
            return null;
          }
          if (meta.kind === 'gate') {
            const gateId = node.id;
            const isFocused = tabStopId === gateId;
            const isSelected = selectedId === gateId;
            return (
              <g
                key={node.id}
                ref={(element) => {
                  registerNode(gateId, element);
                }}
                className="graph-node"
                role="button"
                tabIndex={isFocused ? 0 : -1}
                transform={`translate(${node.x}, ${node.y})`}
                data-testid={`pr-graph-node-${node.id}`}
                aria-label={meta.label}
                aria-pressed={isSelected}
                onFocus={() => {
                  setFocusedId(gateId);
                }}
                onClick={() => {
                  onSelect(gateId);
                }}
                onKeyDown={(event) => {
                  handleKeyDown(event, gateId);
                }}
              >
                <rect
                  className="graph-node-focus-ring"
                  x={-4}
                  y={-4}
                  width={NODE_WIDTH + 8}
                  height={NODE_HEIGHT + 8}
                  rx={10}
                />
                <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={6} />
                <text x={8} y={28} className="graph-node-text">
                  {meta.label}
                </text>
              </g>
            );
          }

          const snapshot = meta.snapshot;
          const ref = meta.id;
          const blockedId = `pr-graph-blocked-desc-${ref.replaceAll('/', '-')}`;
          const review = reviewAttr(snapshot?.pr.reviewDecision ?? null);
          const ci = snapshot?.pr.ci.state ?? 'pending';
          const blocked = (snapshot?.blockedBy.length ?? 0) > 0;
          const isFocused = tabStopId === ref;
          const isSelected = selectedId === ref;
          const isCritical = criticalPath.has(ref);
          const accessibleName = prNodeAccessibleName(ref, review, ci, blocked);

          return (
            <g
              key={node.id}
              ref={(element) => {
                registerNode(ref, element);
              }}
              className="graph-node"
              role="button"
              tabIndex={isFocused ? 0 : -1}
              data-testid={`pr-graph-node-${ref}`}
              data-ci={ci}
              data-review={review}
              data-blocked={blocked ? 'true' : undefined}
              data-critical-path={isCritical ? 'true' : undefined}
              aria-label={accessibleName}
              aria-pressed={isSelected}
              aria-describedby={blocked ? blockedId : undefined}
              transform={`translate(${node.x}, ${node.y})`}
              onFocus={() => {
                setFocusedId(ref);
              }}
              onClick={() => {
                onSelect(ref);
              }}
              onKeyDown={(event) => {
                handleKeyDown(event, ref);
              }}
            >
              <rect
                className="graph-node-focus-ring"
                x={-4}
                y={-4}
                width={NODE_WIDTH + 8}
                height={NODE_HEIGHT + 8}
                rx={10}
              />
              <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={6} />
              <text x={8} y={20} className="graph-node-text">
                {ref}
              </text>
              <text x={8} y={36} className="graph-node-text">
                {review} · {ci}
              </text>
            </g>
          );
        })}
      </svg>
      {prs.map((snapshot) => {
        if (snapshot.blockedBy.length === 0) {
          return null;
        }
        const ref = prRef(snapshot);
        const blockedId = `pr-graph-blocked-desc-${ref.replaceAll('/', '-')}`;
        return (
          <div key={ref} id={blockedId} data-testid={`pr-graph-blocked-${ref}`}>
            <p className="graph-blocked-label">Blocked: {ref}</p>
            <ul>
              {snapshot.blockedBy.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        );
      })}
      <ul className="sr-only">
        {layout.nodes.map((node) => {
          const meta = graph.meta.get(node.id);
          if (!meta) {
            return <li key={node.id}>{node.id}</li>;
          }
          if (meta.kind === 'gate') {
            return <li key={node.id}>{meta.label}</li>;
          }
          const snapshot = meta.snapshot;
          const review = reviewAttr(snapshot?.pr.reviewDecision ?? null);
          const ci = snapshot?.pr.ci.state ?? 'pending';
          const blocked = (snapshot?.blockedBy.length ?? 0) > 0;
          return <li key={node.id}>{prNodeAccessibleName(meta.id, review, ci, blocked)}</li>;
        })}
        {visibleDependencies.map((dep) => (
          <li key={`${dep.from}-${edgeTarget(dep)}-${dep.kind}`}>
            {dep.from} {dep.kind} {edgeTarget(dep)}
            {dep.source === 'inferred' ? ' (inferred)' : ''}
          </li>
        ))}
      </ul>
    </div>
  );
}

function prRef(snapshot: PrSnapshot): string {
  return `${snapshot.pr.repo}#${snapshot.pr.number}`;
}

function reviewAttr(
  decision: PrSnapshot['pr']['reviewDecision'],
): 'waiting' | 'changes_requested' | 'approved' {
  if (decision === 'APPROVED') {
    return 'approved';
  }
  if (decision === 'CHANGES_REQUESTED') {
    return 'changes_requested';
  }
  return 'waiting';
}

function edgeTarget(dep: PrGraphDependency): string {
  if ('to' in dep && dep.to) {
    return dep.to;
  }
  if ('gate' in dep && dep.gate) {
    return dep.gate;
  }
  return '';
}

function buildPrGraphInput(
  prs: readonly PrSnapshot[],
  dependencies: readonly PrGraphDependency[],
): {
  readonly nodes: { readonly id: string; readonly lane?: string }[];
  readonly edges: DagEdgeInput[];
  readonly lanes: readonly string[];
  readonly meta: Map<string, GraphNodeMeta>;
} {
  const meta = new Map<string, GraphNodeMeta>();
  const laneSet = new Set<string>();

  for (const snapshot of prs) {
    const id = prRef(snapshot);
    laneSet.add(snapshot.pr.repo);
    meta.set(id, {
      id,
      kind: 'pr',
      label: id,
      snapshot,
    });
  }

  for (const dep of dependencies) {
    const target = edgeTarget(dep);
    if ('gate' in dep && dep.gate && !('to' in dep && dep.to)) {
      meta.set(dep.gate, {
        id: dep.gate,
        kind: 'gate',
        label: dep.gate,
      });
    }
    if (target && !meta.has(target) && target.includes('#')) {
      const repo = target.split('#')[0] ?? target;
      laneSet.add(repo);
      meta.set(target, {
        id: target,
        kind: 'pr',
        label: target,
      });
    }
  }

  const lanes = [...laneSet].sort((a, b) => a.localeCompare(b, 'en'));
  const nodes = [...meta.values()].map((node) => ({
    id: node.id,
    lane: node.kind === 'pr' && node.id.includes('#') ? node.id.split('#')[0] : undefined,
  }));

  const edges: DagEdgeInput[] = [];
  for (const dep of dependencies) {
    const to = edgeTarget(dep);
    if (!to) {
      continue;
    }
    edges.push({ from: dep.from, to, kind: dep.kind });
  }

  return { nodes, edges, lanes, meta };
}

function mapEdges(deps: readonly PrGraphDependency[]): Map<string, PrGraphDependency> {
  const map = new Map<string, PrGraphDependency>();
  for (const dep of deps) {
    map.set(`${dep.from}|${edgeTarget(dep)}|${dep.kind}`, dep);
  }
  return map;
}

function prNodeAccessibleName(
  ref: string,
  review: ReturnType<typeof reviewAttr>,
  ci: PrSnapshot['pr']['ci']['state'],
  blocked: boolean,
): string {
  const parts = [ref, `${review} review`, `CI ${ci}`];
  if (blocked) {
    parts.push('blocked');
  }
  return parts.join(', ');
}

function edgeLabelMidpoint(points: readonly { readonly x: number; readonly y: number }[]): {
  x: number;
  y: number;
} {
  if (points.length === 0) {
    return { x: 0, y: 0 };
  }
  if (points.length === 1) {
    return points[0] ?? { x: 0, y: 0 };
  }
  const start = points[0] ?? { x: 0, y: 0 };
  const end = points[points.length - 1] ?? start;
  return {
    x: (start.x + end.x) / 2,
    y: (start.y + end.y) / 2,
  };
}

function resolveTabStop(
  focusedId: string | null,
  selectedId: string | null,
  focusOrder: readonly string[],
): string | null {
  if (focusedId !== null && focusOrder.includes(focusedId)) {
    return focusedId;
  }
  if (selectedId !== null && focusOrder.includes(selectedId)) {
    return selectedId;
  }
  return focusOrder[0] ?? null;
}

function nextAlongEdge(
  nodeId: string,
  direction: 'forward' | 'backward',
  layout: DagLayout,
  edges: readonly DagEdgeInput[],
): string | null {
  const node = layout.nodes.find((entry) => entry.id === nodeId);
  if (!node) {
    return null;
  }
  const candidates =
    direction === 'forward'
      ? edges.filter((edge) => edge.from === nodeId).map((edge) => edge.to)
      : edges.filter((edge) => edge.to === nodeId).map((edge) => edge.from);

  const positioned = candidates
    .map((id) => layout.nodes.find((entry) => entry.id === id))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, 'en'));

  const adjacent = positioned.filter((entry) =>
    direction === 'forward' ? entry.layer === node.layer + 1 : entry.layer === node.layer - 1,
  );
  if (adjacent.length > 0) {
    return adjacent[0]?.id ?? null;
  }

  const distant =
    direction === 'forward'
      ? positioned.filter((entry) => entry.layer > node.layer)
      : positioned.filter((entry) => entry.layer < node.layer);
  if (distant.length === 0) {
    return null;
  }
  distant.sort((a, b) => {
    const layerDeltaA = Math.abs(a.layer - node.layer);
    const layerDeltaB = Math.abs(b.layer - node.layer);
    if (layerDeltaA !== layerDeltaB) {
      return layerDeltaA - layerDeltaB;
    }
    return a.order - b.order || a.id.localeCompare(b.id, 'en');
  });
  return distant[0]?.id ?? null;
}

function siblingInLayer(nodeId: string, layout: DagLayout, delta: number): string | null {
  const node = layout.nodes.find((entry) => entry.id === nodeId);
  if (!node) {
    return null;
  }
  const siblings = layout.nodes
    .filter((entry) => entry.layer === node.layer)
    .sort((a, b) => a.y - b.y || a.order - b.order || a.id.localeCompare(b.id, 'en'));
  const index = siblings.findIndex((entry) => entry.id === nodeId);
  return siblings[index + delta]?.id ?? null;
}

type LaneBand = {
  readonly lane: string;
  readonly y: number;
  readonly height: number;
  readonly labelY: number;
};

function computeLaneBands(layout: DagLayout, lanes: readonly string[]): readonly LaneBand[] {
  const padding = 8;
  const bands: LaneBand[] = [];

  for (const lane of lanes) {
    const laneNodes = layout.nodes.filter((node) => node.lane === lane);
    if (laneNodes.length === 0) {
      continue;
    }
    const top = Math.min(...laneNodes.map((node) => node.y));
    const bottom = Math.max(...laneNodes.map((node) => node.y)) + NODE_HEIGHT;
    const y = top - padding;
    const height = bottom - top + padding * 2;
    bands.push({
      lane,
      y,
      height,
      labelY: y + 14,
    });
  }

  return bands;
}
