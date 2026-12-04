// SPDX-License-Identifier: Apache-2.0
// Intake dossier message. Every fact must cite at least one source.

import { Type, type Static } from '@sinclair/typebox';

import {
  ConfidenceSchema,
  GitShaSchema,
  IdSchema,
  IntakeDepthSchema,
  Sha256RefSchema,
  WorkOriginSchema,
} from '../common';

const objectOptions = { additionalProperties: false as const };

export const FACT_TYPES = [
  'code-behaviour',
  'configuration',
  'decision',
  'process',
  'product-intent',
  'opinion',
] as const;
export type FactType = (typeof FACT_TYPES)[number];
const FactTypeSchema = Type.Union(FACT_TYPES.map((value) => Type.Literal(value)));

export const INTAKE_QUESTION_AUDIENCES = ['me', 'reporter', 'owner', 'other'] as const;
export type IntakeQuestionAudience = (typeof INTAKE_QUESTION_AUDIENCES)[number];
const IntakeQuestionAudienceSchema = Type.Union(
  INTAKE_QUESTION_AUDIENCES.map((value) => Type.Literal(value)),
);

export const INTAKE_QUESTION_STATUSES = [
  'open',
  'sent',
  'answered',
  'assumed',
  'withdrawn',
] as const;
export type IntakeQuestionStatus = (typeof INTAKE_QUESTION_STATUSES)[number];
const IntakeQuestionStatusSchema = Type.Union(
  INTAKE_QUESTION_STATUSES.map((value) => Type.Literal(value)),
);

const DossierSectionTextSchema = Type.Object(
  {
    text: Type.String(),
    sources: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);

const DossierAcceptanceCriterionSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    text: Type.String(),
    sources: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);

const DossierSpecSchema = Type.Object(
  {
    flavour: Type.String({ minLength: 1 }),
    status: Type.Union([
      Type.Literal('refreshed'),
      Type.Literal('reconstructed'),
      Type.Literal('confirmed'),
    ]),
    sections: Type.Record(
      Type.String(),
      Type.Union([DossierSectionTextSchema, Type.Array(DossierAcceptanceCriterionSchema)]),
    ),
  },
  objectOptions,
);

export const DossierFact = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    claim: Type.String(),
    type: FactTypeSchema,
    confidence: ConfidenceSchema,
    sources: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);
export type DossierFact = Static<typeof DossierFact>;

const DossierConflictStatusSchema = Type.Union([
  Type.Literal('open'),
  Type.Literal('resolved'),
  Type.String({ pattern: '^asked:[a-zA-Z0-9_-]+$' }),
]);

export const DossierConflict = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    about: Type.String(),
    between: Type.Array(Type.String(), { minItems: 2 }),
    suggested: Type.String(),
    status: DossierConflictStatusSchema,
  },
  objectOptions,
);
export type DossierConflict = Static<typeof DossierConflict>;

export const DossierQuestion = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    blocking: Type.Boolean(),
    audience: IntakeQuestionAudienceSchema,
    status: IntakeQuestionStatusSchema,
  },
  objectOptions,
);
export type DossierQuestion = Static<typeof DossierQuestion>;

export const IntakeDossier = Type.Object(
  {
    schema: Type.Literal('ambrosio.intake-dossier@1'),
    intakeId: IdSchema,
    workItem: Type.String({ minLength: 1 }),
    origin: WorkOriginSchema,
    depth: IntakeDepthSchema,
    depthReasons: Type.Array(Type.String(), { minItems: 1 }),
    inputs: Type.Object(
      {
        ticketSnapshot: IdSchema,
        snapshotHash: Sha256RefSchema,
        brainWatermark: Type.Integer({ minimum: 0 }),
        repos: Type.Record(Type.String(), GitShaSchema),
      },
      objectOptions,
    ),
    spec: DossierSpecSchema,
    facts: Type.Array(DossierFact),
    conflicts: Type.Array(DossierConflict),
    relatedWork: Type.Array(
      Type.Object(
        {
          kind: Type.String({ minLength: 1 }),
          ref: Type.String({ minLength: 1 }),
          note: Type.Optional(Type.String()),
        },
        objectOptions,
      ),
    ),
    gaps: Type.Array(
      Type.Object(
        {
          source: Type.String(),
          reason: Type.String(),
        },
        objectOptions,
      ),
    ),
    readiness: Type.Object(
      {
        definitionOfReady: Type.Union([Type.Literal('passes'), Type.Literal('fails')]),
        missing: Type.Array(Type.String()),
        blocking: Type.Array(Type.String()),
      },
      objectOptions,
    ),
    questions: Type.Array(DossierQuestion),
    assumptions: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          text: Type.String(),
          acceptedBy: Type.String(),
        },
        objectOptions,
      ),
    ),
    recommendation: Type.Object(
      {
        workKind: Type.String({ minLength: 1 }),
        profiles: Type.Array(Type.String()),
        repos: Type.Array(Type.String()),
      },
      objectOptions,
    ),
    usage: Type.Object(
      {
        toolCalls: Type.Integer({ minimum: 0 }),
        minutes: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    hash: Sha256RefSchema,
  },
  objectOptions,
);
export type IntakeDossier = Static<typeof IntakeDossier>;
