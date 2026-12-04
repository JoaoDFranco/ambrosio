// SPDX-License-Identifier: Apache-2.0
// Orchestration plan message. The plan binds to the intake dossier hash it was built from.

import { Type, type Static } from '@sinclair/typebox';

import {
  CursorUsageSchema,
  HarnessKindSchema,
  IdSchema,
  IntakeDepthSchema,
  ModelClassSchema,
  PrDependencyKindSchema,
  RepoNameSchema,
  Sha256RefSchema,
  WorkOriginSchema,
} from '../common';

const objectOptions = { additionalProperties: false as const };

export const PLAN_STEP_MODES = ['ask', 'plan', 'agent'] as const;
export type PlanStepMode = (typeof PLAN_STEP_MODES)[number];
const PlanStepModeSchema = Type.Union(PLAN_STEP_MODES.map((value) => Type.Literal(value)));

const BlueprintRefSchema = Type.String({
  pattern: '^[a-z0-9][a-z0-9-]*@[0-9]+$',
});

const PlanIntakeSchema = Type.Object(
  {
    id: IdSchema,
    origin: WorkOriginSchema,
    depth: IntakeDepthSchema,
    dossierHash: Sha256RefSchema,
    openBlockingQuestions: Type.Integer({ minimum: 0 }),
    assumptions: Type.Array(Type.String()),
  },
  objectOptions,
);

const PlanStepBudgetSchema = Type.Object(
  {
    minutes: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

export const PlanStep = Type.Object(
  {
    id: IdSchema,
    role: Type.String({ minLength: 1 }),
    blueprint: BlueprintRefSchema,
    modelClass: ModelClassSchema,
    repo: Type.Optional(RepoNameSchema),
    mode: Type.Optional(PlanStepModeSchema),
    harness: Type.Optional(HarnessKindSchema),
    dependsOn: Type.Array(Type.String()),
    independentOf: Type.Optional(Type.Array(Type.String())),
    opensPr: Type.Optional(Type.String({ minLength: 1 })),
    budget: Type.Optional(PlanStepBudgetSchema),
  },
  objectOptions,
);
export type PlanStep = Static<typeof PlanStep>;

const ExpectedPrSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    repo: RepoNameSchema,
    title: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const PlanPrEdge = Type.Object(
  {
    from: Type.String({ minLength: 1 }),
    to: Type.String({ minLength: 1 }),
    kind: PrDependencyKindSchema,
  },
  objectOptions,
);
export type PlanPrEdge = Static<typeof PlanPrEdge>;

const FeatureFlagPlanSchema = Type.Object(
  {
    flagName: Type.String({ minLength: 1 }),
    type: Type.String({ minLength: 1 }),
    scope: Type.Optional(Type.String()),
    default: Type.String({ minLength: 1 }),
    rolloutSteps: Type.Optional(Type.Array(Type.String())),
    cleanupTicket: Type.Optional(Type.String()),
  },
  objectOptions,
);

const PlanEstimateSchema = Type.Object(
  {
    minutes: Type.Integer({ minimum: 0 }),
    cursorUsage: CursorUsageSchema,
  },
  objectOptions,
);

/** Records agents considered but not used in the plan. */
const ConsideredAgentSchema = Type.Object(
  {
    agent: Type.String({ minLength: 1 }),
    used: Type.Boolean(),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

/** Waivers when a required agent cannot be included. */
const AgentWaiverSchema = Type.Object(
  {
    agent: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const OrchestrationPlan = Type.Object(
  {
    planId: IdSchema,
    workItem: Type.String({ minLength: 1 }),
    profile: Type.String({ minLength: 1 }),
    variant: Type.String({ minLength: 1 }),
    intake: PlanIntakeSchema,
    steps: Type.Array(PlanStep, { minItems: 1 }),
    expectedPrs: Type.Array(ExpectedPrSchema),
    prEdges: Type.Array(PlanPrEdge),
    featureFlagPlan: Type.Optional(FeatureFlagPlanSchema),
    policyBundleHash: Sha256RefSchema,
    risks: Type.Array(Type.String()),
    questions: Type.Array(Type.String()),
    estimate: PlanEstimateSchema,
    consideredAgents: Type.Optional(Type.Array(ConsideredAgentSchema)),
    waivers: Type.Optional(Type.Array(AgentWaiverSchema)),
  },
  objectOptions,
);
export type OrchestrationPlan = Static<typeof OrchestrationPlan>;
