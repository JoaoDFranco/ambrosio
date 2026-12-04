// SPDX-License-Identifier: Apache-2.0
// Runner step spec, results and run events.

import { Type, type Static } from '@sinclair/typebox';

import {
  ErrorCodeSchema,
  Iso8601Schema,
  SemVerSchema,
  Sha256RefSchema,
  ThinkingLevelSchema,
} from '../common';

import { ToolPolicy } from './tool-policy';

const objectOptions = { additionalProperties: false as const };

const relativePathNoParentSegment = Type.String({
  minLength: 1,
  pattern: '^(?!.*\\.\\.)(?:[^/\\0]+(?:/[^/\\0]+)*)?$',
});

export const OutputContract = Type.Object(
  {
    path: relativePathNoParentSegment,
    schema: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type OutputContract = Static<typeof OutputContract>;

export const RunStepSpec = Type.Object(
  {
    worktreePath: Type.String({ minLength: 1 }),
    blueprint: Type.Object(
      {
        key: Type.String({ minLength: 1 }),
        version: SemVerSchema,
        compiledHash: Sha256RefSchema,
      },
      objectOptions,
    ),
    model: Type.Object(
      {
        id: Type.String({ minLength: 1 }),
        thinking: Type.Optional(ThinkingLevelSchema),
      },
      objectOptions,
    ),
    prompt: Type.String({ minLength: 1 }),
    contextPackPath: Type.String({ minLength: 1 }),
    outputs: Type.Array(OutputContract, { minItems: 1 }),
    budgets: Type.Object(
      {
        maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
        maxCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
        timeoutSec: Type.Integer({ minimum: 1 }),
      },
      objectOptions,
    ),
    toolPolicy: ToolPolicy,
  },
  objectOptions,
);
export type RunStepSpec = Static<typeof RunStepSpec>;

export const STEP_RESULT_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'budget_exceeded',
] as const;
export type StepResultStatus = (typeof STEP_RESULT_STATUSES)[number];
const StepResultStatusSchema = Type.Union(STEP_RESULT_STATUSES.map((value) => Type.Literal(value)));

export const StepResult = Type.Object(
  {
    status: StepResultStatusSchema,
    artifacts: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          hash: Sha256RefSchema,
          schemaValid: Type.Boolean(),
        },
        objectOptions,
      ),
    ),
    usage: Type.Object(
      {
        turns: Type.Optional(Type.Integer()),
        inputTokens: Type.Optional(Type.Integer()),
        outputTokens: Type.Optional(Type.Integer()),
        durationSec: Type.Number({ minimum: 0 }),
      },
      objectOptions,
    ),
    costUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    error: Type.Optional(
      Type.Object(
        {
          code: ErrorCodeSchema,
          message: Type.String(),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type StepResult = Static<typeof StepResult>;

export const RUN_EVENT_TYPES = [
  'started',
  'assistant_delta',
  'tool_call',
  'tool_result',
  'file_edit',
  'usage',
  'error',
  'completed',
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

const runEventBase = {
  at: Iso8601Schema,
  seq: Type.Integer({ minimum: 0 }),
};

export const RunEvent = Type.Union([
  Type.Object({ type: Type.Literal('started'), ...runEventBase }, objectOptions),
  Type.Object(
    { type: Type.Literal('assistant_delta'), delta: Type.String(), ...runEventBase },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('tool_call'),
      tool: Type.String({ minLength: 1 }),
      args: Type.Unknown(),
      ...runEventBase,
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('tool_result'),
      tool: Type.String({ minLength: 1 }),
      result: Type.Unknown(),
      ...runEventBase,
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('file_edit'),
      path: Type.String({ minLength: 1 }),
      ...runEventBase,
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('usage'),
      turns: Type.Optional(Type.Integer()),
      inputTokens: Type.Optional(Type.Integer()),
      outputTokens: Type.Optional(Type.Integer()),
      ...runEventBase,
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('error'),
      code: ErrorCodeSchema,
      message: Type.String(),
      ...runEventBase,
    },
    objectOptions,
  ),
  Type.Object({ type: Type.Literal('completed'), ...runEventBase }, objectOptions),
]);
export type RunEvent = Static<typeof RunEvent>;
