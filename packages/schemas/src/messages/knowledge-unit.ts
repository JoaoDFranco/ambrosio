// SPDX-License-Identifier: Apache-2.0
// Knowledge unit machine format.

import { Type, type Static } from '@sinclair/typebox';

import {
  ClassificationSchema,
  ConfidenceSchema,
  Iso8601Schema,
  IsoDateSchema,
  NamespacedKeySchema,
} from '../common';

const objectOptions = { additionalProperties: false as const };

export const KU_STATUSES = [
  'proposed',
  'accepted',
  'deprecated',
  'superseded',
  'rejected',
] as const;
export type KuStatus = (typeof KU_STATUSES)[number];
const KuStatusSchema = Type.Union(KU_STATUSES.map((value) => Type.Literal(value)));

export const KU_RELATION_TYPES = [
  'refines',
  'supports',
  'contradicts',
  'supersedes',
  'depends_on',
  'part_of',
  'implements',
  'example_of',
  'applies_to',
  'cites',
] as const;
export type KuRelationType = (typeof KU_RELATION_TYPES)[number];
const KuRelationTypeSchema = Type.Union(KU_RELATION_TYPES.map((value) => Type.Literal(value)));

export const EVIDENCE_STANCES = ['supports', 'contradicts', 'mentions'] as const;
export type EvidenceStance = (typeof EVIDENCE_STANCES)[number];
const EvidenceStanceSchema = Type.Union(EVIDENCE_STANCES.map((value) => Type.Literal(value)));

export const HALF_LIFE_CLASSES = ['short', 'medium', 'long'] as const;
export type HalfLifeClass = (typeof HALF_LIFE_CLASSES)[number];
const HalfLifeClassSchema = Type.Union(HALF_LIFE_CLASSES.map((value) => Type.Literal(value)));

const KuSchemaIdSchema = Type.String({
  pattern: '^ambrosio\\.ku/[a-z0-9-]+@[1-9][0-9]*$',
});

const DokLevelSchema = Type.Integer({ minimum: 1, maximum: 4 });

export const KnowledgeUnitScope = Type.Object(
  {
    domains: Type.Array(Type.String()),
    concepts: Type.Array(Type.String()),
    repos: Type.Array(Type.String()),
    paths: Type.Optional(Type.Array(Type.String())),
    services: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);
export type KnowledgeUnitScope = Static<typeof KnowledgeUnitScope>;

const KnowledgeUnitTrackSchema = Type.Object(
  {
    statement: Type.String(),
    actor: Type.String(),
    model: Type.String(),
  },
  objectOptions,
);

const KnowledgeUnitTracksSchema = Type.Object(
  {
    human: Type.Union([KnowledgeUnitTrackSchema, Type.Null()]),
    machine: Type.Union([KnowledgeUnitTrackSchema, Type.Null()]),
  },
  objectOptions,
);

const KnowledgeUnitEvidenceSchema = Type.Object(
  {
    source: Type.String(),
    locator: Type.Record(Type.String(), Type.Unknown()),
    quote: Type.Optional(Type.String()),
    stance: EvidenceStanceSchema,
  },
  objectOptions,
);

const KnowledgeUnitValiditySchema = Type.Object(
  {
    observedAt: IsoDateSchema,
    validFrom: Type.Union([IsoDateSchema, Type.Null()]),
    validTo: Type.Union([IsoDateSchema, Type.Null()]),
    lastVerifiedAt: IsoDateSchema,
  },
  objectOptions,
);

const KnowledgeUnitRelationSchema = Type.Object(
  {
    type: KuRelationTypeSchema,
    target: Type.String(),
  },
  objectOptions,
);

const KnowledgeUnitProvenanceSchema = Type.Object(
  {
    createdBy: Type.String(),
    acceptedBy: Type.String(),
    acceptedAt: Iso8601Schema,
  },
  objectOptions,
);

const knowledgeUnitCore = {
  schema: KuSchemaIdSchema,
  key: NamespacedKeySchema,
  rev: Type.Integer({ minimum: 1 }),
  workspace: Type.String({ minLength: 1 }),
  status: KuStatusSchema,
  confidence: ConfidenceSchema,
  humanConfirmed: Type.Boolean(),
  classification: ClassificationSchema,
  halfLife: HalfLifeClassSchema,
  scope: KnowledgeUnitScope,
  statement: Type.String(),
  body: Type.Record(Type.String(), Type.Unknown()),
  tracks: KnowledgeUnitTracksSchema,
  evidence: Type.Array(KnowledgeUnitEvidenceSchema),
  validity: KnowledgeUnitValiditySchema,
  relations: Type.Array(KnowledgeUnitRelationSchema),
  provenance: KnowledgeUnitProvenanceSchema,
};

/** DOK null is allowed only for the question flavour. */
export const KnowledgeUnit = Type.Union([
  Type.Object(
    {
      ...knowledgeUnitCore,
      flavour: Type.Literal('question'),
      dok: Type.Union([Type.Null(), DokLevelSchema]),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...knowledgeUnitCore,
      flavour: Type.String({ minLength: 1 }),
      dok: DokLevelSchema,
    },
    objectOptions,
  ),
]);
export type KnowledgeUnit = Static<typeof KnowledgeUnit>;
