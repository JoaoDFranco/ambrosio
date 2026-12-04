// SPDX-License-Identifier: Apache-2.0
// Context manifest for a workflow step; every item is content-hashed so a run can be replayed
// against exactly the context it saw.

import { Type, type Static } from '@sinclair/typebox';

import { IdSchema, Sha256RefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const CONTEXT_ITEM_TYPES = [
  'ticket-spec',
  'intake-dossier',
  'ku',
  'code-example',
  'skill',
  'rubric',
  'reference',
  'artifact',
] as const;
export type ContextItemType = (typeof CONTEXT_ITEM_TYPES)[number];
const ContextItemTypeSchema = Type.Union(CONTEXT_ITEM_TYPES.map((value) => Type.Literal(value)));

export const ContextItem = Type.Object(
  {
    type: ContextItemTypeSchema,
    ref: Type.String(),
    reason: Type.Optional(Type.String()),
    tokens: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type ContextItem = Static<typeof ContextItem>;

export const ContextManifest = Type.Object(
  {
    stepId: IdSchema,
    budgetTokens: Type.Integer({ minimum: 0 }),
    usedTokens: Type.Integer({ minimum: 0 }),
    items: Type.Array(ContextItem),
    hash: Sha256RefSchema,
    policyBundleHash: Type.Optional(Sha256RefSchema),
    brainWatermark: Type.Optional(Type.Integer({ minimum: 0 })),
    bagSnapshotHash: Type.Optional(Sha256RefSchema),
  },
  objectOptions,
);
export type ContextManifest = Static<typeof ContextManifest>;
