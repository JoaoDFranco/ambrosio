// SPDX-License-Identifier: Apache-2.0
// Knowledge reference message. References never record who authored the referenced code.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, UnitRefSchema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const REFERENCE_KINDS = [
  'exemplar',
  'convention',
  'pitfall',
  'check',
  'source',
  'note',
  'counter_example',
] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];
const ReferenceKindSchema = Type.Union(REFERENCE_KINDS.map((value) => Type.Literal(value)));

export const REFERENCE_SOURCE_KINDS = [
  'my_note',
  'review_comment',
  'verdict',
  'merged_code',
  'run_outcome',
  'import',
  'manual',
] as const;
export type ReferenceSourceKind = (typeof REFERENCE_SOURCE_KINDS)[number];

const PublicReferenceSourceKindSchema = Type.Union(
  REFERENCE_SOURCE_KINDS.filter((value) => value !== 'merged_code').map((value) =>
    Type.Literal(value),
  ),
);

const ReferenceSourceKindSchema = Type.Union(
  REFERENCE_SOURCE_KINDS.map((value) => Type.Literal(value)),
);

const ReferenceSourceSchema = Type.Object(
  {
    kind: ReferenceSourceKindSchema,
    review: Type.Optional(Type.String()),
    note: Type.Optional(Type.String()),
  },
  objectOptions,
);

const PublicReferenceSourceSchema = Type.Object(
  {
    kind: PublicReferenceSourceKindSchema,
    review: Type.Optional(Type.String()),
    note: Type.Optional(Type.String()),
  },
  objectOptions,
);

export const REFERENCE_STATUSES = ['candidate', 'active', 'stale', 'retired'] as const;
export type ReferenceStatus = (typeof REFERENCE_STATUSES)[number];
const ReferenceStatusSchema = Type.Union(REFERENCE_STATUSES.map((value) => Type.Literal(value)));

export const REFERENCE_ORIGINS = ['human', 'machine', 'mixed'] as const;
export type ReferenceOrigin = (typeof REFERENCE_ORIGINS)[number];
const ReferenceOriginSchema = Type.Union(REFERENCE_ORIGINS.map((value) => Type.Literal(value)));

const ReferencePointerPrSchema = Type.Object(
  {
    kind: Type.Literal('pr'),
    ref: Type.String({ minLength: 1 }),
    mergedSha: Type.Optional(GitShaSchema),
  },
  objectOptions,
);

const ReferencePointerCodeSchema = Type.Object(
  {
    kind: Type.Literal('code'),
    repo: Type.String({ minLength: 1 }),
    path: Type.String({ minLength: 1 }),
    symbol: Type.Optional(Type.String()),
    sha: GitShaSchema,
  },
  objectOptions,
);

const ReferencePointerKuSchema = Type.Object(
  {
    kind: Type.Literal('ku'),
    ref: UnitRefSchema,
  },
  objectOptions,
);

const ReferencePointerThreadSchema = Type.Object(
  {
    kind: Type.Literal('thread'),
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const ReferencePointer = Type.Union([
  ReferencePointerPrSchema,
  ReferencePointerCodeSchema,
  ReferencePointerKuSchema,
  ReferencePointerThreadSchema,
]);
export type ReferencePointer = Static<typeof ReferencePointer>;

const AppliesWhenSchema = Type.Object(
  {
    repos: Type.Optional(Type.Array(Type.String())),
    paths: Type.Optional(Type.Array(Type.String())),
    languages: Type.Optional(Type.Array(Type.String())),
    flavours: Type.Optional(Type.Array(Type.String())),
    labels: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);

const ReferenceUsageSchema = Type.Object(
  {
    injected: Type.Integer({ minimum: 0 }),
    cited: Type.Integer({ minimum: 0 }),
    lastCitedRun: Type.Optional(Type.String()),
  },
  objectOptions,
);

const knowledgeReferenceCore = {
  id: Type.Optional(UuidSchema),
  key: Type.String({
    pattern: '^[a-z0-9-]+/ref/[a-z0-9-]+@r[1-9][0-9]*$',
  }),
  agents: Type.Array(Type.String(), { minItems: 1 }),
  kind: ReferenceKindSchema,
  body: Type.String({ minLength: 1 }),
  pointers: Type.Array(ReferencePointer),
  appliesWhen: AppliesWhenSchema,
  origin: ReferenceOriginSchema,
  status: ReferenceStatusSchema,
  weight: Type.Number({ minimum: 0, maximum: 1 }),
  usage: ReferenceUsageSchema,
  lastVerifiedSha: Type.Optional(GitShaSchema),
};

export const KnowledgeReference = Type.Union([
  Type.Object(
    {
      ...knowledgeReferenceCore,
      layer: Type.Literal('public'),
      source: PublicReferenceSourceSchema,
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...knowledgeReferenceCore,
      layer: Type.Union([Type.Literal('team'), Type.Literal('personal')]),
      source: ReferenceSourceSchema,
    },
    objectOptions,
  ),
]);
export type KnowledgeReference = Static<typeof KnowledgeReference>;
