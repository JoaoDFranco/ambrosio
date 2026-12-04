// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import {
  ALLEN_RELATIONS,
  AllenRelationSchema,
  DecisionEdgeSchema,
  DecisionTraceRequestSchema,
} from './decision-graph-schemas';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('decision graph schemas', () => {
  it('accepts a complete decision edge and rejects a blank rationale', () => {
    const edge = {
      id: id(1),
      workspaceId: id(2),
      fromUnitId: id(3),
      toUnitId: id(4),
      causalKind: 'CAUSED',
      rationale: 'The outage forced the migration.',
      evidenceId: id(5),
      createdAt: '2026-07-15T10:00:00Z',
    };
    expect(Value.Check(DecisionEdgeSchema, edge)).toBe(true);
    expect(Value.Check(DecisionEdgeSchema, { ...edge, rationale: '' })).toBe(false);
    expect(Value.Check(DecisionEdgeSchema, { ...edge, causalKind: 'LIKED' })).toBe(false);
  });

  it('bounds trace hops between 1 and 10', () => {
    const base = { unitKey: 'unit-a', direction: 'upstream' };
    expect(Value.Check(DecisionTraceRequestSchema, { ...base, maxHops: 10 })).toBe(true);
    expect(Value.Check(DecisionTraceRequestSchema, { ...base, maxHops: 11 })).toBe(false);
    expect(Value.Check(DecisionTraceRequestSchema, { ...base, maxHops: 0 })).toBe(false);
  });

  it('lists thirteen distinct interval relations', () => {
    expect(new Set(ALLEN_RELATIONS).size).toBe(13);
    expect(Value.Check(AllenRelationSchema, 'met_by')).toBe(true);
    expect(Value.Check(AllenRelationSchema, 'near')).toBe(false);
  });
});
