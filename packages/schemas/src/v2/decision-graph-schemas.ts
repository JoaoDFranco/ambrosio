// SPDX-License-Identifier: Apache-2.0
// Causal decision edges, trace requests, the interval relation vocabulary and corroboration badges.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const CAUSAL_KINDS = ['CAUSED', 'INFLUENCED', 'PRECEDENT_FOR'] as const;
export type CausalKind = (typeof CAUSAL_KINDS)[number];
export const CausalKindSchema = Type.Union(CAUSAL_KINDS.map((v) => Type.Literal(v)));

export const DecisionEdgeSchema = Type.Object(
  {
    id: UuidSchema,
    workspaceId: UuidSchema,
    fromUnitId: UuidSchema,
    toUnitId: UuidSchema,
    causalKind: CausalKindSchema,
    rationale: Type.String({ minLength: 1, maxLength: 2000 }),
    evidenceId: UuidSchema,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type DecisionEdge = Static<typeof DecisionEdgeSchema>;

export const DECISION_TRACE_DIRECTIONS = ['upstream', 'downstream'] as const;
export type DecisionTraceDirection = (typeof DECISION_TRACE_DIRECTIONS)[number];

export const DecisionTraceRequestSchema = Type.Object(
  {
    unitKey: Type.String({ minLength: 1 }),
    direction: Type.Union(DECISION_TRACE_DIRECTIONS.map((v) => Type.Literal(v))),
    maxHops: Type.Integer({ minimum: 1, maximum: 10, default: 6 }),
  },
  objectOptions,
);
export type DecisionTraceRequest = Static<typeof DecisionTraceRequestSchema>;

export const DecisionTraceNodeSchema = Type.Object(
  {
    unitKey: Type.String({ minLength: 1 }),
    depth: Type.Integer({ minimum: 1 }),
    path: Type.Array(Type.String({ minLength: 1 })),
    causalKind: CausalKindSchema,
  },
  objectOptions,
);
export type DecisionTraceNode = Static<typeof DecisionTraceNodeSchema>;

export const ALLEN_RELATIONS = [
  'before',
  'meets',
  'overlaps',
  'starts',
  'during',
  'finishes',
  'equals',
  'after',
  'met_by',
  'overlapped_by',
  'started_by',
  'contains',
  'finished_by',
] as const;
export type AllenRelation = (typeof ALLEN_RELATIONS)[number];
export const AllenRelationSchema = Type.Union(ALLEN_RELATIONS.map((v) => Type.Literal(v)));

export const CORROBORATION_BADGES = ['Quarantine', 'Bronze', 'Silver', 'Gold'] as const;
export type CorroborationBadge = (typeof CORROBORATION_BADGES)[number];
export const CorroborationBadgeSchema = Type.Union(
  CORROBORATION_BADGES.map((v) => Type.Literal(v)),
);
