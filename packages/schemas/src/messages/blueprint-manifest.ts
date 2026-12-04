// SPDX-License-Identifier: Apache-2.0
// Blueprint manifest: a reusable agent recipe with its lane, skills and tool policy.

import { Type, type Static } from '@sinclair/typebox';

import {
  ModelClassSchema,
  NamespacedKeySchema,
  RunnerKindSchema,
  SemVerSchema,
  ThinkingLevelSchema,
} from '../common';

const objectOptions = { additionalProperties: false as const };

export const BLUEPRINT_LANES = ['interactive', 'background'] as const;
export type BlueprintLane = (typeof BLUEPRINT_LANES)[number];
const BlueprintLaneSchema = Type.Union(BLUEPRINT_LANES.map((value) => Type.Literal(value)));

const BlueprintContextSchema = Type.Object(
  {
    knowledgeFlavours: Type.Array(Type.String()),
    scope: Type.String(),
    maxTokens: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

const BlueprintShellPolicySchema = Type.Object(
  {
    allow: Type.Array(Type.String()),
    deny: Type.Array(Type.String()),
  },
  objectOptions,
);

const BlueprintToolsSchema = Type.Object(
  {
    shell: BlueprintShellPolicySchema,
    mcp: Type.Array(Type.String()),
    network: Type.Boolean(),
  },
  objectOptions,
);

const BlueprintInputSchema = Type.Object(
  {
    schema: Type.String(),
  },
  objectOptions,
);

const BlueprintOutputSchema = Type.Object(
  {
    path: Type.String(),
    schema: Type.String(),
  },
  objectOptions,
);

const BlueprintBudgetsSchema = Type.Object(
  {
    maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
    maxCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
    timeoutSec: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

export const BlueprintManifest = Type.Object(
  {
    apiVersion: Type.Literal('ambrosio/v1'),
    kind: Type.Literal('Blueprint'),
    metadata: Type.Object(
      {
        key: NamespacedKeySchema,
        version: SemVerSchema,
        role: Type.String(),
        description: Type.String(),
      },
      objectOptions,
    ),
    spec: Type.Object(
      {
        lane: BlueprintLaneSchema,
        modelClass: ModelClassSchema,
        thinking: ThinkingLevelSchema,
        runtime: Type.Array(RunnerKindSchema, { minItems: 1 }),
        instructions: Type.String(),
        skills: Type.Array(Type.String()),
        rubrics: Type.Array(Type.String()),
        context: BlueprintContextSchema,
        tools: BlueprintToolsSchema,
        inputs: BlueprintInputSchema,
        outputs: Type.Array(BlueprintOutputSchema, { minItems: 1 }),
        budgets: BlueprintBudgetsSchema,
        evals: Type.String(),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type BlueprintManifest = Static<typeof BlueprintManifest>;
