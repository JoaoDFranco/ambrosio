// SPDX-License-Identifier: Apache-2.0
// Agent Gateway turns and streaming events. Requests never carry API keys; final events carry
// typed blocks only.

import { Type, type Static } from '@sinclair/typebox';

import { ErrorCodeSchema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const CHAT_KINDS = [
  'brain',
  'ticket',
  'intake',
  'plan',
  'run',
  'review',
  'sql',
  'slack',
] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];
const ChatKindSchema = Type.Union(CHAT_KINDS.map((value) => Type.Literal(value)));

export const AGENT_MODES = ['ask', 'plan', 'agent'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
const AgentModeSchema = Type.Union(AGENT_MODES.map((value) => Type.Literal(value)));

export const AgentTurnRequest = Type.Object(
  {
    sessionId: UuidSchema,
    chatKind: ChatKindSchema,
    skill: Type.String({ minLength: 1 }),
    mode: AgentModeSchema,
    workspacePath: Type.String({ minLength: 1 }),
    prompt: Type.String({ minLength: 1 }),
    contextPackPath: Type.Optional(Type.String({ minLength: 1 })),
    cursorChatId: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type AgentTurnRequest = Static<typeof AgentTurnRequest>;

const AgentFinalSubjectSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const AgentFinalBlock = Type.Union([
  Type.Object({ kind: Type.Literal('answer'), text: Type.String() }, objectOptions),
  Type.Object({ kind: Type.Literal('citations'), refs: Type.Array(Type.String()) }, objectOptions),
  Type.Object(
    {
      kind: Type.Literal('explainer_request'),
      subject: AgentFinalSubjectSchema,
    },
    objectOptions,
  ),
  Type.Object(
    { kind: Type.Literal('proposals'), items: Type.Array(Type.Unknown()) },
    objectOptions,
  ),
]);
export type AgentFinalBlock = Static<typeof AgentFinalBlock>;

const ToolEventStatusSchema = Type.Union([
  Type.Literal('requested'),
  Type.Literal('allowed'),
  Type.Literal('denied'),
]);

export const AgentEvent = Type.Union([
  Type.Object(
    {
      type: Type.Literal('started'),
      cursorChatId: Type.Optional(Type.String({ minLength: 1 })),
    },
    objectOptions,
  ),
  Type.Object({ type: Type.Literal('delta'), text: Type.String() }, objectOptions),
  Type.Object(
    {
      type: Type.Literal('tool'),
      name: Type.String({ minLength: 1 }),
      status: ToolEventStatusSchema,
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('final'),
      blocks: Type.Array(AgentFinalBlock, { minItems: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('error'),
      code: ErrorCodeSchema,
      message: Type.String(),
    },
    objectOptions,
  ),
  Type.Object(
    {
      type: Type.Literal('unavailable'),
      reason: Type.String({ minLength: 1 }),
    },
    objectOptions,
  ),
]);
export type AgentEvent = Static<typeof AgentEvent>;
