// SPDX-License-Identifier: Apache-2.0
// Brain unit flavour definition.

import { Type, type Static } from '@sinclair/typebox';

import { NamespacedKeySchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const MEMORY_TYPES = ['episodic', 'semantic', 'procedural', 'normative', 'meta'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
const MemoryTypeSchema = Type.Union(MEMORY_TYPES.map((value) => Type.Literal(value)));

const FlavourJsonSchema = Type.Object(
  {
    required: Type.Array(Type.String()),
    properties: Type.Record(Type.String(), Type.Unknown()),
  },
  objectOptions,
);

const UnitFlavourVerificationSchema = Type.Object(
  {
    method: Type.String({ minLength: 1 }),
    anchor: Type.Optional(Type.String({ minLength: 1 })),
    source: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);

const UnitFlavourAuthoritySchema = Type.Object(
  {
    code: Type.Number({ minimum: 0, maximum: 1 }),
    tests: Type.Number({ minimum: 0, maximum: 1 }),
    doc: Type.Number({ minimum: 0, maximum: 1 }),
    meeting: Type.Number({ minimum: 0, maximum: 1 }),
    slack: Type.Number({ minimum: 0, maximum: 1 }),
  },
  objectOptions,
);

export const UnitFlavour = Type.Object(
  {
    key: NamespacedKeySchema,
    memoryType: MemoryTypeSchema,
    schema: FlavourJsonSchema,
    verification: UnitFlavourVerificationSchema,
    halfLifeDays: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    authority: UnitFlavourAuthoritySchema,
    dok: Type.Array(Type.Integer({ minimum: 1, maximum: 4 }), {
      uniqueItems: true,
      minItems: 0,
      maxItems: 4,
    }),
    template: Type.String({ minLength: 1 }),
    extractors: Type.Array(Type.String({ minLength: 1 })),
    curationReviewDays: Type.Optional(Type.Integer({ minimum: 1 })),
    requiresHumanAuthorship: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type UnitFlavour = Static<typeof UnitFlavour>;
