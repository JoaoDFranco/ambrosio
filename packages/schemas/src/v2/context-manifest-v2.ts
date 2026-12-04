// SPDX-License-Identifier: Apache-2.0
// Context manifest v2: what a pack contained, why, how each unit scored and how well it covered
// the question, hashed so a run can be replayed against exactly this context.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, IdSchema, Iso8601Schema, Sha256RefSchema } from '../common';
import { BrainKeySchema } from './brain-binding-schemas';

const objectOptions = { additionalProperties: false as const };

export const CONFIDENCE_METHODS = ['calibrated-band', 'owner', 'outcome'] as const;
export type ConfidenceMethod = (typeof CONFIDENCE_METHODS)[number];

const RankSchema = Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]);

export const ScoreTraceSchema = Type.Object(
  {
    ranks: Type.Object(
      { lexical: RankSchema, structural: RankSchema, vector: RankSchema },
      objectOptions,
    ),
    fusedScore: Type.Number(),
    rerankScore: Type.Union([Type.Number(), Type.Null()]),
    hopPath: Type.Array(Type.String()),
    filtersPassed: Type.Array(Type.String()),
    activityFactor: Type.Number({ minimum: 0 }),
    anchoredCommitCount28d: Type.Integer({ minimum: 0 }),
    confidenceMethod: Type.Union(CONFIDENCE_METHODS.map((value) => Type.Literal(value))),
    calibrationVersion: Type.Integer({ minimum: 0 }),
    originBrain: Type.String(),
  },
  objectOptions,
);
export type ScoreTraceShape = Static<typeof ScoreTraceSchema>;

export const CONTEXT_ITEM_TYPES_V2 = [
  'policy',
  't1',
  'scope',
  'unit',
  'bag',
  'spec',
  'dossier',
] as const;
export type ContextItemTypeV2 = (typeof CONTEXT_ITEM_TYPES_V2)[number];

export const CONTEXT_SUB_QUERY_KINDS = ['lex', 'vec'] as const;

export const CHANGE_LINE_PATTERN = '^[^\\s]+@r[0-9]+ ';
export const MAX_CHANGE_LINES = 10;

export const ContextItemV2Schema = Type.Object(
  {
    type: Type.Union(CONTEXT_ITEM_TYPES_V2.map((value) => Type.Literal(value))),
    ref: Type.String(),
    reason: Type.String(),
    tokens: Type.Integer({ minimum: 0 }),
    scoreTrace: Type.Optional(ScoreTraceSchema),
    flags: Type.Array(Type.String()),
    originBrain: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type ContextItemV2 = Static<typeof ContextItemV2Schema>;

export const ContextManifestV2Schema = Type.Object(
  {
    stepId: IdSchema,
    workItemId: IdSchema,
    budgetTokens: Type.Integer({ minimum: 0 }),
    usedTokens: Type.Integer({ minimum: 0 }),
    maxUnits: Type.Integer({ minimum: 0 }),
    changesetWatermark: Type.Integer(),
    asOf: Iso8601Schema,
    baseCommit: Type.Union([GitShaSchema, Type.Null()]),
    federatedBrainsMounted: Type.Array(BrainKeySchema),
    subQueries: Type.Array(
      Type.Object(
        {
          kind: Type.Union(CONTEXT_SUB_QUERY_KINDS.map((value) => Type.Literal(value))),
          text: Type.String(),
        },
        objectOptions,
      ),
    ),
    coverage: Type.Object(
      {
        ratio: Type.Number({ minimum: 0, maximum: 1 }),
        matchedConcepts: Type.Array(Type.String()),
        missingConcepts: Type.Array(Type.String()),
        gapInstruction: Type.Optional(Type.String()),
      },
      objectOptions,
    ),
    changesSinceLastRun: Type.Array(Type.String({ pattern: CHANGE_LINE_PATTERN }), {
      maxItems: MAX_CHANGE_LINES,
    }),
    items: Type.Array(ContextItemV2Schema),
    exclusions: Type.Object({ restricted: Type.Integer({ minimum: 0 }) }, objectOptions),
    hash: Sha256RefSchema,
  },
  objectOptions,
);
export type ContextManifestV2 = Static<typeof ContextManifestV2Schema>;
