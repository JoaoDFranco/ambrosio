// SPDX-License-Identifier: Apache-2.0
// Acyclic causal decision edges and bounded, visibility-aware chain tracing.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { CausalKind, DecisionTraceNode } from '@ambrosio/schemas';

export const DECISION_MAX_HOPS = 10;

export type DecisionEdgeDraft = {
  readonly fromUnitId: string;
  readonly toUnitId: string;
  readonly causalKind: CausalKind;
  readonly rationale: string;
  readonly evidenceId: string;
};

export type DecisionEdgeRow = {
  readonly fromUnitId: string;
  readonly toUnitId: string;
  readonly causalKind: CausalKind;
};

type EdgeEnds = { readonly fromUnitId: string; readonly toUnitId: string };

function cycleError(path: readonly string[]): AppError {
  return appError('conflict', 'a decision edge may not create a causal cycle', {
    reason: 'causal_cycle_detected',
    path,
  });
}

/**
 * Returns the cycle that adding `from -> to` would close (starting and ending at `from`), or null
 * when the edge keeps the graph acyclic. Iterative breadth-first search over every causal kind.
 */
export function wouldCreateCycle(
  edges: readonly EdgeEnds[],
  from: string,
  to: string,
): readonly string[] | null {
  if (from === to) {
    return [from, from];
  }
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.fromUnitId);
    if (list === undefined) {
      outgoing.set(edge.fromUnitId, [edge.toUnitId]);
    } else {
      list.push(edge.toUnitId);
    }
  }
  const parent = new Map<string, string | null>([[to, null]]);
  const queue: string[] = [to];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (current === undefined) {
      continue;
    }
    if (current === from) {
      const forward: string[] = [];
      let step: string | null | undefined = current;
      while (step !== null && step !== undefined) {
        forward.push(step);
        step = parent.get(step);
      }
      return [from, ...forward.reverse()];
    }
    for (const next of outgoing.get(current) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, current);
        queue.push(next);
      }
    }
  }
  return null;
}

export function validateDecisionEdge(
  draft: DecisionEdgeDraft,
  existing: readonly EdgeEnds[],
): Result<DecisionEdgeDraft> {
  if (draft.rationale.trim().length === 0) {
    return err(appError('validation_failed', 'a decision edge needs a rationale'));
  }
  if (draft.evidenceId.trim().length === 0) {
    return err(appError('validation_failed', 'a decision edge needs evidence'));
  }
  const cycle = wouldCreateCycle(existing, draft.fromUnitId, draft.toUnitId);
  if (cycle !== null) {
    return err(cycleError(cycle));
  }
  return ok(draft);
}

/**
 * Breadth-first walk along causal edges. A unit the caller cannot see is neither returned nor
 * traversed, so hidden ancestry never leaks through a visible node. Output is ordered by depth,
 * then unit key.
 */
export function traceDecisionChain(
  edges: readonly DecisionEdgeRow[],
  start: string,
  direction: 'upstream' | 'downstream',
  maxHops: number,
  visible: (unitId: string) => boolean,
): Result<readonly DecisionTraceNode[]> {
  if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > DECISION_MAX_HOPS) {
    return err(
      appError('validation_failed', `maxHops must be an integer from 1 to ${DECISION_MAX_HOPS}`),
    );
  }
  if (!visible(start)) {
    return ok([]);
  }
  const neighbours = new Map<string, { readonly unit: string; readonly kind: CausalKind }[]>();
  for (const edge of edges) {
    const key = direction === 'upstream' ? edge.toUnitId : edge.fromUnitId;
    const unit = direction === 'upstream' ? edge.fromUnitId : edge.toUnitId;
    const list = neighbours.get(key) ?? [];
    list.push({ unit, kind: edge.causalKind });
    neighbours.set(key, list);
  }
  const seen = new Set<string>([start]);
  const nodes: DecisionTraceNode[] = [];
  let frontier: { readonly unit: string; readonly path: readonly string[] }[] = [
    { unit: start, path: [start] },
  ];
  for (let depth = 1; depth <= maxHops && frontier.length > 0; depth += 1) {
    const next: { readonly unit: string; readonly path: readonly string[] }[] = [];
    for (const item of frontier) {
      for (const edge of neighbours.get(item.unit) ?? []) {
        if (seen.has(edge.unit) || !visible(edge.unit)) {
          continue;
        }
        seen.add(edge.unit);
        const path = [...item.path, edge.unit];
        nodes.push({ unitKey: edge.unit, depth, path, causalKind: edge.kind });
        next.push({ unit: edge.unit, path });
      }
    }
    frontier = next;
  }
  nodes.sort(
    (a, b) => a.depth - b.depth || (a.unitKey < b.unitKey ? -1 : a.unitKey > b.unitKey ? 1 : 0),
  );
  return ok(nodes);
}
