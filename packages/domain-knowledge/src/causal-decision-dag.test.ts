// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  traceDecisionChain,
  validateDecisionEdge,
  wouldCreateCycle,
  type DecisionEdgeDraft,
  type DecisionEdgeRow,
} from './causal-decision-dag';

const draft = (
  from: string,
  to: string,
  over: Partial<DecisionEdgeDraft> = {},
): DecisionEdgeDraft => ({
  fromUnitId: from,
  toUnitId: to,
  causalKind: 'CAUSED',
  rationale: 'because',
  evidenceId: 'evidence-1',
  ...over,
});

const row = (from: string, to: string): DecisionEdgeRow => ({
  fromUnitId: from,
  toUnitId: to,
  causalKind: 'CAUSED',
});

describe('validateDecisionEdge', () => {
  it('rejects a three-unit cycle with the cycle path', () => {
    const result = validateDecisionEdge(draft('C', 'A'), [row('A', 'B'), row('B', 'C')]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details).toEqual({
        reason: 'causal_cycle_detected',
        path: ['C', 'A', 'B', 'C'],
      });
    }
  });

  it('rejects a self-loop', () => {
    const result = validateDecisionEdge(draft('A', 'A'), []);
    expect(!result.ok && result.error.details).toEqual({
      reason: 'causal_cycle_detected',
      path: ['A', 'A'],
    });
  });

  it('rejects a blank rationale and missing evidence', () => {
    const blank = validateDecisionEdge(draft('A', 'B', { rationale: '   ' }), []);
    expect(!blank.ok && blank.error.code).toBe('validation_failed');
    const noEvidence = validateDecisionEdge(draft('A', 'B', { evidenceId: '' }), []);
    expect(!noEvidence.ok && noEvidence.error.code).toBe('validation_failed');
  });

  it('accepts an edge that keeps the graph acyclic', () => {
    const result = validateDecisionEdge(draft('A', 'C'), [row('A', 'B'), row('B', 'C')]);
    expect(result.ok).toBe(true);
    expect(wouldCreateCycle([row('A', 'B')], 'A', 'C')).toBeNull();
  });
});

describe('traceDecisionChain', () => {
  const chain = Array.from({ length: 12 }, (_, i) => row(`u${i}`, `u${i + 1}`));

  it('returns nodes by depth with their paths', () => {
    const result = traceDecisionChain(chain, 'u0', 'downstream', 8, () => true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toHaveLength(8);
      expect(result.value[7]?.unitKey).toBe('u8');
      expect(result.value[7]?.depth).toBe(8);
      expect(result.value[1]?.path).toEqual(['u0', 'u1', 'u2']);
    }
  });

  it('walks upstream', () => {
    const result = traceDecisionChain(chain, 'u3', 'upstream', 6, () => true);
    expect(result.ok && result.value.map((n) => n.unitKey)).toEqual(['u2', 'u1', 'u0']);
  });

  it('rejects more than ten hops', () => {
    const result = traceDecisionChain(chain, 'u0', 'downstream', 11, () => true);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('stops at a hidden middle node so ancestry behind it stays hidden', () => {
    const result = traceDecisionChain(chain, 'u0', 'downstream', 6, (id) => id !== 'u2');
    expect(result.ok && result.value.map((n) => n.unitKey)).toEqual(['u1']);
  });

  it('terminates on a malformed cycle', () => {
    const result = traceDecisionChain(
      [row('a', 'b'), row('b', 'a')],
      'a',
      'downstream',
      10,
      () => true,
    );
    expect(result.ok && result.value.map((n) => n.unitKey)).toEqual(['b']);
  });
});
