// SPDX-License-Identifier: Apache-2.0
// Hover explainer payload: WHAT and WHY tabs plus the actions offered on a code symbol.

import { Type, type Static } from '@sinclair/typebox';

import { RelativePathSchema } from './harness-schemas';

const objectOptions = { additionalProperties: false as const };

export const HOVER_EXPLAINER_SCHEMA_ID = 'ambrosio.hover-explainer@2' as const;

export const GOVERNING_UNIT_PATTERN = '^[a-z0-9/_-]+@r[0-9]+$';

export const HoverCodeExplainerPayloadSchema = Type.Object(
  {
    repoSlug: Type.String({ minLength: 1 }),
    filePath: RelativePathSchema,
    blobSha: Type.String({ minLength: 1 }),
    astNodeRange: Type.Object(
      {
        startLine: Type.Integer({ minimum: 0 }),
        startCol: Type.Integer({ minimum: 0 }),
        endLine: Type.Integer({ minimum: 0 }),
        endCol: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    symbol: Type.String({ minLength: 1 }),
    latencyMs: Type.Number({ minimum: 0 }),
    what: Type.Object(
      {
        summarySte100: Type.String({ minLength: 1 }),
        signature: Type.String(),
        inferredType: Type.Optional(Type.String()),
        microExample: Type.String({ pattern: '^[^\\n]*(\\n[^\\n]*){0,2}$' }),
        docRefs: Type.Array(
          Type.Object(
            { ref: Type.String({ minLength: 1 }), note: Type.Optional(Type.String()) },
            objectOptions,
          ),
        ),
      },
      objectOptions,
    ),
    why: Type.Object(
      {
        ticketOrSpecRef: Type.Optional(Type.String({ minLength: 1 })),
        specClause: Type.Optional(Type.String({ minLength: 1 })),
        governingUnits: Type.Array(Type.String({ pattern: GOVERNING_UNIT_PATTERN })),
        callers: Type.Array(Type.String({ minLength: 1 })),
        callees: Type.Array(Type.String({ minLength: 1 })),
        blastRadiusSummary: Type.String(),
      },
      objectOptions,
    ),
    actions: Type.Object(
      { canSteerPatch: Type.Boolean(), canLockAsPreference: Type.Boolean() },
      objectOptions,
    ),
  },
  { ...objectOptions, $id: HOVER_EXPLAINER_SCHEMA_ID },
);
export type HoverCodeExplainerPayload = Static<typeof HoverCodeExplainerPayloadSchema>;
