// SPDX-License-Identifier: Apache-2.0
// Workflow definition.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, IdSchema, NamespacedKeySchema, SemVerSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const WORKFLOW_STEP_KINDS = ['agent', 'deterministic', 'gate', 'wait'] as const;
export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

const WorkflowStepBindingSchema = Type.Object(
  {
    destination: Type.Optional(Type.String()),
    headSha: Type.Optional(GitShaSchema),
  },
  objectOptions,
);

const SettingRefSchema = Type.Object({ setting: Type.String() }, objectOptions);

const RoundCapSchema = Type.Union([Type.Integer({ minimum: 1 }), SettingRefSchema]);

const workflowStepBase = {
  id: IdSchema,
  mandatory: Type.Optional(Type.Boolean()),
  readOnly: Type.Optional(Type.Boolean()),
  enabledBy: Type.Optional(Type.String()),
  skipWhen: Type.Optional(Type.String()),
};

const AgentStepWithBlueprintSchema = Type.Object(
  {
    ...workflowStepBase,
    kind: Type.Literal('agent'),
    blueprint: Type.String(),
    uses: Type.Optional(Type.Never()),
    inputs: Type.Optional(Type.Array(Type.String())),
    outputs: Type.Optional(Type.Array(Type.String())),
    mode: Type.Optional(Type.String()),
    foreach: Type.Optional(Type.String()),
    parallel: Type.Optional(Type.Boolean()),
    roundCap: Type.Optional(RoundCapSchema),
  },
  objectOptions,
);

const AgentStepWithUsesSchema = Type.Object(
  {
    ...workflowStepBase,
    kind: Type.Literal('agent'),
    uses: Type.String(),
    blueprint: Type.Optional(Type.Never()),
    inputs: Type.Optional(Type.Array(Type.String())),
    outputs: Type.Optional(Type.Array(Type.String())),
    mode: Type.Optional(Type.String()),
    foreach: Type.Optional(Type.String()),
    parallel: Type.Optional(Type.Boolean()),
    roundCap: Type.Optional(RoundCapSchema),
  },
  objectOptions,
);

const DeterministicStepSchema = Type.Object(
  {
    ...workflowStepBase,
    kind: Type.Literal('deterministic'),
    action: Type.String(),
    uses: Type.Optional(Type.Array(Type.String())),
    approvalAction: Type.Optional(Type.String()),
  },
  objectOptions,
);

const GateStepSchema = Type.Object(
  {
    ...workflowStepBase,
    kind: Type.Literal('gate'),
    approvalAction: Type.Optional(Type.String()),
    binding: Type.Optional(WorkflowStepBindingSchema),
  },
  objectOptions,
);

const WaitStepSchema = Type.Object(
  {
    ...workflowStepBase,
    kind: Type.Literal('wait'),
    until: Type.Optional(Type.String()),
  },
  objectOptions,
);

export const WorkflowStep = Type.Union([
  AgentStepWithBlueprintSchema,
  AgentStepWithUsesSchema,
  DeterministicStepSchema,
  GateStepSchema,
  WaitStepSchema,
]);
export type WorkflowStep = Static<typeof WorkflowStep>;

export const WorkflowDefinition = Type.Object(
  {
    apiVersion: Type.Literal('ambrosio/v1'),
    kind: Type.Literal('Workflow'),
    metadata: Type.Object(
      {
        key: NamespacedKeySchema,
        version: SemVerSchema,
      },
      objectOptions,
    ),
    spec: Type.Object(
      {
        mandatory: Type.Optional(Type.Boolean()),
        budgets: Type.Optional(SettingRefSchema),
        maxQuestionsPerRound: Type.Optional(SettingRefSchema),
        maxRounds: Type.Optional(SettingRefSchema),
        steps: Type.Array(WorkflowStep),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type WorkflowDefinition = Static<typeof WorkflowDefinition>;
