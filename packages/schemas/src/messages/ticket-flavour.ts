// SPDX-License-Identifier: Apache-2.0
// Ticket flavour configuration.

import { Type, type Static } from '@sinclair/typebox';

import { NamespacedKeySchema, SemVerSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const SECTION_FORMATS = ['paragraph', 'bullets', 'checklist', 'links', 'short'] as const;
export type SectionFormat = (typeof SECTION_FORMATS)[number];
const SectionFormatSchema = Type.Union(SECTION_FORMATS.map((value) => Type.Literal(value)));

const TicketFlavourBoardSchema = Type.Union([
  Type.Object(
    {
      id: Type.Union([Type.String(), Type.Integer(), Type.Null()]),
    },
    objectOptions,
  ),
  Type.Object({ name: Type.String() }, objectOptions),
]);

const TicketFlavourIterationSchema = Type.Object(
  {
    allowBacklog: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);

const TicketFlavourTargetSchema = Type.Object(
  {
    kind: Type.String(),
    requiredFields: Type.Optional(Type.Array(Type.String())),
    board: Type.Optional(TicketFlavourBoardSchema),
    iteration: Type.Optional(TicketFlavourIterationSchema),
  },
  objectOptions,
);

const TicketFlavourTitleSchema = Type.Object(
  {
    style: Type.String(),
    prefix: Type.Optional(Type.String()),
    maxLength: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  objectOptions,
);

const standardFlavourSectionFields = {
  key: Type.String(),
  heading: Type.String(),
  format: Type.Optional(SectionFormatSchema),
  guidance: Type.Optional(Type.String()),
};

/** Sections require exactly one of `required` or `requiredWhen`. */
const StandardFlavourSectionSchema = Type.Union([
  Type.Object(
    {
      ...standardFlavourSectionFields,
      required: Type.Boolean(),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...standardFlavourSectionFields,
      requiredWhen: Type.String(),
    },
    objectOptions,
  ),
]);

/** The feature-flag plan section uses `id`, not `key`. */
export const FeatureFlagPlanSectionSchema = Type.Object(
  {
    id: Type.Literal('featureFlagPlan'),
    requiredWhen: Type.String(),
    fields: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);
export type FeatureFlagPlanSection = Static<typeof FeatureFlagPlanSectionSchema>;

export const FlavourSection = Type.Union([
  FeatureFlagPlanSectionSchema,
  StandardFlavourSectionSchema,
]);
export type FlavourSection = Static<typeof FlavourSection>;

const TicketFlavourGranularitySchema = Type.Object(
  {
    maxAcceptanceCriteria: Type.Optional(Type.Integer({ minimum: 1 })),
    splitWhen: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);

const TicketFlavourWriterSchema = Type.Object(
  {
    blueprint: Type.String(),
    exemplars: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);

export const TicketFlavour = Type.Object(
  {
    apiVersion: Type.Literal('ambrosio/v1'),
    kind: Type.Literal('TicketFlavour'),
    metadata: Type.Object(
      {
        key: NamespacedKeySchema,
        version: SemVerSchema,
        extends: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
      },
      objectOptions,
    ),
    spec: Type.Object(
      {
        target: TicketFlavourTargetSchema,
        title: TicketFlavourTitleSchema,
        sections: Type.Array(FlavourSection),
        rules: Type.Array(Type.String()),
        granularity: Type.Optional(TicketFlavourGranularitySchema),
        writer: TicketFlavourWriterSchema,
        workflow: Type.Union([Type.String(), Type.Null()]),
        policyBundles: Type.Optional(Type.Array(Type.String())),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type TicketFlavour = Static<typeof TicketFlavour>;
