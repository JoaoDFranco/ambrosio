// SPDX-License-Identifier: Apache-2.0
import type { OrchestrationPlan } from '@ambrosio/schemas';
import { isErr, truncate } from '@ambrosio/kernel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  layoutDag,
  longestChain,
  NODE_WIDTH,
  type DagEdgeInput,
  type DagLayout,
  type DagLayoutNode,
} from './layout-dag.js';

/** Default chosen: plan step nodes show role, blueprint, repo, and meta on separate rows */
const PLAN_NODE_HEIGHT = 64;

/** Default chosen: fit labels inside NODE_WIDTH minus padding and optional right badges */
const PLAN_LABEL_MAX = 22;
const PLAN_LABEL_MAX_NARROW = 14;

export type PlanGraphProps = {
  readonly plan: OrchestrationPlan;
  readonly selectedStepId: string | null;
  readonly onSelectStep: (stepId: string | null) => void;
};

type StepMeta = {
  readonly id: string;
  readonly role: string;
  readonly blueprint: string;
  readonly modelClass: string;
  readonly repo?: string;
  readonly mode?: string;
  readonly budgetMinutes?: number;
  readonly opensPr?: string;
};

export function PlanGraph(props: PlanGraphProps): React.JSX.Element {
  const { plan, selectedStepId, onSelectStep } = props;
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const nodeRefs = useRef(new Map<string, SVGGElement>());

  const stepMeta = useMemo(() => buildStepMeta(plan), [plan]);
  const dagInput = useMemo(() => planToDag(plan), [plan]);
  const layoutResult = useMemo(
    () => layoutDag(dagInput, { nodeHeight: PLAN_NODE_HEIGHT }),
    [dagInput],
  );

  const layout = layoutResult.ok ? layoutResult.value : null;
  const criticalPath = useMemo(
    () => (layout ? new Set(longestChain(layout)) : new Set<string>()),
    [layout],
  );

  const nodesByLayer = useMemo(() => groupNodesByLayer(layout), [layout]);
  const parallelLayers = useMemo(() => findParallelLayers(nodesByLayer), [nodesByLayer]);
  const focusOrder = useMemo(() => buildFocusOrder(layout), [layout]);

  useEffect(() => {
    const tabStop = resolveTabStop(focusedId, selectedStepId, focusOrder);
    if (tabStop !== focusedId) {
      setFocusedId(tabStop);
    }
  }, [focusOrder, focusedId, selectedStepId]);

  const registerNode = useCallback((id: string, element: SVGGElement | null) => {
    if (element) {
      nodeRefs.current.set(id, element);
    } else {
      nodeRefs.current.delete(id);
    }
  }, []);

  const tabStopId = resolveTabStop(focusedId, selectedStepId, focusOrder);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent, nodeId: string) => {
      if (!layout) {
        return;
      }
      const edges = dagInput.edges;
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
          onSelectStep(nodeId);
          break;
        case 'Escape':
          event.preventDefault();
          onSelectStep(null);
          break;
        default:
          break;
      }
    },
    [dagInput.edges, focusOrder, layout, onSelectStep],
  );

  if (plan.steps.length === 0) {
    return (
      <div data-testid="plan-graph-empty" className="graph-viewport">
        No plan steps to show.
      </div>
    );
  }

  if (isErr(layoutResult)) {
    const cycle = layoutResult.error.details?.cycle?.join(' → ') ?? layoutResult.error.message;
    return (
      <div role="alert" data-testid="plan-graph-error" className="graph-viewport">
        {cycle}
      </div>
    );
  }

  if (!layout) {
    return (
      <div role="alert" data-testid="plan-graph-error" className="graph-viewport">
        Layout failed.
      </div>
    );
  }

  return (
    <div className="graph-viewport" data-testid="plan-graph">
      <svg
        role="group"
        aria-label="Plan steps"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
      >
        {layout.edges.map((edge) => (
          <polyline
            key={`${edge.from}-${edge.to}`}
            className="graph-edge"
            points={edge.points.map((point) => `${point.x},${point.y}`).join(' ')}
          />
        ))}
        {layout.nodes.map((node) => {
          const meta = stepMeta.get(node.id);
          const isParallel = parallelLayers.has(node.layer);
          const isSelected = selectedStepId === node.id;
          const isFocused = tabStopId === node.id;
          const isCritical = criticalPath.has(node.id);
          const label = meta ? `${meta.id} ${meta.role}${isParallel ? ', parallel' : ''}` : node.id;
          const nodeDescriptionId = `plan-graph-node-desc-${node.id}`;
          const metaLine = [
            meta?.modelClass,
            meta?.mode,
            meta?.budgetMinutes ? `${meta.budgetMinutes}m` : '',
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <g
              key={node.id}
              ref={(element) => {
                registerNode(node.id, element);
              }}
              className="graph-node"
              role="button"
              tabIndex={isFocused ? 0 : -1}
              data-testid={`plan-graph-node-${node.id}`}
              data-critical-path={isCritical ? 'true' : undefined}
              aria-label={label}
              aria-pressed={isSelected}
              aria-describedby={nodeDescriptionId}
              transform={`translate(${node.x}, ${node.y})`}
              onFocus={() => {
                setFocusedId(node.id);
              }}
              onClick={() => {
                onSelectStep(node.id);
              }}
              onKeyDown={(event) => {
                handleKeyDown(event, node.id);
              }}
            >
              <rect
                className="graph-node-focus-ring"
                x={-4}
                y={-4}
                width={NODE_WIDTH + 8}
                height={PLAN_NODE_HEIGHT + 8}
                rx={10}
              />
              <rect width={NODE_WIDTH} height={PLAN_NODE_HEIGHT} rx={6} />
              <PlanGraphNodeText
                x={8}
                y={14}
                text={meta?.role ?? node.id}
                max={meta?.opensPr || isParallel ? PLAN_LABEL_MAX_NARROW : PLAN_LABEL_MAX}
              />
              {meta?.opensPr ? (
                <text x={152} y={14} className="graph-node-text" textAnchor="end">
                  PR
                </text>
              ) : null}
              {isParallel ? (
                <text x={152} y={26} className="graph-node-text" textAnchor="end">
                  parallel
                </text>
              ) : null}
              <PlanGraphNodeText x={8} y={26} text={meta?.blueprint ?? ''} max={PLAN_LABEL_MAX} />
              <PlanGraphNodeText x={8} y={38} text={meta?.repo ?? ''} max={PLAN_LABEL_MAX} />
              <PlanGraphNodeText x={8} y={50} text={metaLine} max={PLAN_LABEL_MAX} />
            </g>
          );
        })}
      </svg>
      <ul className="sr-only">
        {layout.nodes.map((node) => {
          const meta = stepMeta.get(node.id);
          return (
            <li key={node.id} id={`plan-graph-node-desc-${node.id}`}>
              {meta ? planStepAltText(meta, parallelLayers.has(node.layer)) : node.id}
            </li>
          );
        })}
        {layout.edges.map((edge) => (
          <li key={`${edge.from}-${edge.to}`}>
            {edge.to} depends on {edge.from}
          </li>
        ))}
      </ul>
    </div>
  );
}

function truncateNodeLabel(text: string, max: number): string {
  if (text.length === 0) {
    return '';
  }
  return truncate(text, max);
}

type PlanGraphNodeTextProps = {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly max: number;
  readonly textAnchor?: 'end' | 'middle' | 'start';
};

function PlanGraphNodeText(props: PlanGraphNodeTextProps): React.JSX.Element {
  const { x, y, text, max, textAnchor } = props;
  const display = truncateNodeLabel(text, max);
  const showFullTextTitle = text.length > 0 && display !== text;
  return (
    <text x={x} y={y} className="graph-node-text" textAnchor={textAnchor}>
      {showFullTextTitle ? <title>{text}</title> : null}
      {display}
    </text>
  );
}

function planStepAltText(meta: StepMeta, parallel: boolean): string {
  const parts = [
    `Step ${meta.id}`,
    `role ${meta.role}`,
    `blueprint ${meta.blueprint}`,
    `model ${meta.modelClass}`,
  ];
  if (meta.repo) {
    parts.push(`repo ${meta.repo}`);
  }
  if (meta.mode) {
    parts.push(`mode ${meta.mode}`);
  }
  if (meta.budgetMinutes !== undefined) {
    parts.push(`budget ${meta.budgetMinutes} minutes`);
  }
  if (meta.opensPr) {
    parts.push(`opens PR ${meta.opensPr}`);
  }
  if (parallel) {
    parts.push('parallel');
  }
  return parts.join(', ');
}

function buildStepMeta(plan: OrchestrationPlan): Map<string, StepMeta> {
  const map = new Map<string, StepMeta>();
  for (const step of plan.steps) {
    map.set(step.id, {
      id: step.id,
      role: step.role,
      blueprint: step.blueprint,
      modelClass: step.modelClass,
      repo: step.repo,
      mode: step.mode,
      budgetMinutes: step.budget?.minutes,
      opensPr: step.opensPr,
    });
  }
  return map;
}

function planToDag(plan: OrchestrationPlan): {
  readonly nodes: { readonly id: string }[];
  readonly edges: DagEdgeInput[];
} {
  const nodes = plan.steps.map((step) => ({ id: step.id }));
  const edges: DagEdgeInput[] = [];
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      edges.push({ from: dep, to: step.id });
    }
  }
  return { nodes, edges };
}

function groupNodesByLayer(layout: DagLayout | null): Map<number, DagLayoutNode[]> {
  const map = new Map<number, DagLayoutNode[]>();
  if (!layout) {
    return map;
  }
  for (const node of layout.nodes) {
    const list = map.get(node.layer) ?? [];
    list.push(node);
    map.set(node.layer, list);
  }
  return map;
}

function findParallelLayers(nodesByLayer: Map<number, DagLayoutNode[]>): Set<number> {
  const parallel = new Set<number>();
  for (const [layer, nodes] of nodesByLayer) {
    if (nodes.length > 1) {
      parallel.add(layer);
    }
  }
  return parallel;
}

function buildFocusOrder(layout: DagLayout | null): readonly string[] {
  if (!layout) {
    return [];
  }
  return [...layout.nodes]
    .sort(
      (a, b) =>
        a.layer - b.layer || a.y - b.y || a.order - b.order || a.id.localeCompare(b.id, 'en'),
    )
    .map((node) => node.id);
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

function siblingInLayer(nodeId: string, layout: DagLayout, delta: number): string | null {
  const node = layout.nodes.find((entry) => entry.id === nodeId);
  if (!node) {
    return null;
  }
  const siblings = layout.nodes
    .filter((entry) => entry.layer === node.layer)
    .sort((a, b) => a.y - b.y || a.order - b.order || a.id.localeCompare(b.id, 'en'));
  const index = siblings.findIndex((entry) => entry.id === nodeId);
  const next = siblings[index + delta];
  return next?.id ?? null;
}
