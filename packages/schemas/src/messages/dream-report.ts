// SPDX-License-Identifier: Apache-2.0
// Dream Cycle overnight report. Every proposal carries a confidence in [0, 1] and non-empty evidence.

import { Type, type Static } from '@sinclair/typebox';

const objectOptions = { additionalProperties: false as const };

export const DREAM_PHASES = [
  'snapshot',
  'replay',
  'integrate',
  'verify',
  'forget',
  'rehearse',
] as const;
export type DreamPhase = (typeof DREAM_PHASES)[number];

export const DREAM_PHASE_STATUSES = ['pending', 'running', 'done', 'failed', 'skipped'] as const;
export type DreamPhaseStatus = (typeof DREAM_PHASE_STATUSES)[number];
const DreamPhaseStatusSchema = Type.Union(DREAM_PHASE_STATUSES.map((value) => Type.Literal(value)));

export const DREAM_PROPOSAL_OPS = [
  'ADD',
  'UPDATE',
  'NOOP',
  'DEPRECATE',
  'LINK',
  'MERGE',
  'SPLIT',
  'MOVE',
] as const;
export type DreamProposalOp = (typeof DREAM_PROPOSAL_OPS)[number];
const DreamProposalOpSchema = Type.Union(DREAM_PROPOSAL_OPS.map((value) => Type.Literal(value)));

export const DREAM_RISK_CLASSES = ['A', 'B', 'C', 'D'] as const;
export type DreamRiskClass = (typeof DREAM_RISK_CLASSES)[number];
const DreamRiskClassSchema = Type.Union(DREAM_RISK_CLASSES.map((value) => Type.Literal(value)));

const dreamBudgetSchema = Type.Object(
  {
    usd: Type.Number({ minimum: 0 }),
    minutes: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);

const dreamPhasesSchema = Type.Object(
  {
    snapshot: DreamPhaseStatusSchema,
    replay: DreamPhaseStatusSchema,
    integrate: DreamPhaseStatusSchema,
    verify: DreamPhaseStatusSchema,
    forget: DreamPhaseStatusSchema,
    rehearse: DreamPhaseStatusSchema,
  },
  objectOptions,
);

export const DreamProposal = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    op: DreamProposalOpSchema,
    riskClass: DreamRiskClassSchema,
    units: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    diff: Type.Optional(Type.String()),
    evidence: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    confidence: Type.Number({ minimum: 0, maximum: 1 }),
  },
  objectOptions,
);
export type DreamProposal = Static<typeof DreamProposal>;

export const DreamRunReport = Type.Object(
  {
    dreamRun: Type.String({ minLength: 1 }),
    watermark: Type.Integer({ minimum: 0 }),
    budget: dreamBudgetSchema,
    spent: dreamBudgetSchema,
    phases: dreamPhasesSchema,
    proposals: Type.Array(DreamProposal),
    deferred: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type DreamRunReport = Static<typeof DreamRunReport>;
