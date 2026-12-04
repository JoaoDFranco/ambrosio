// SPDX-License-Identifier: Apache-2.0
// Agent-consumable ticket spec.

import { Type, type Static } from '@sinclair/typebox';

import { ClassificationSchema, SemVerSchema, UnitRefSchema, UuidSchema } from '../common';
import { TicketProviderIdSchema } from '../v2/ticket-provider-schemas';

const objectOptions = { additionalProperties: false as const };

const TicketSchemaIdSchema = Type.String({
  pattern: '^ambrosio\\.ticket/[a-z0-9-]+@[1-9][0-9]*$',
});

const TicketFlavourRefSchema = Type.Object(
  {
    key: Type.String(),
    version: SemVerSchema,
  },
  objectOptions,
);

const TicketSpecTargetSchema = Type.Object(
  {
    provider: TicketProviderIdSchema,
    container: Type.String(),
    kind: Type.String(),
    parentKey: Type.Optional(Type.String()),
    boardId: Type.Optional(Type.String()),
    iterationId: Type.Optional(Type.String()),
  },
  objectOptions,
);

const TicketReferenceSchema = Type.Object(
  {
    kind: Type.Literal('ku'),
    ref: UnitRefSchema,
  },
  objectOptions,
);

const AcceptanceCriterionSchema = Type.Object(
  {
    id: Type.String(),
    text: Type.String(),
    sources: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);

const StudioSectionValueSchema = Type.Union([
  Type.String(),
  Type.Array(Type.String()),
  Type.Array(AcceptanceCriterionSchema),
]);

export const ImportedSectionSourceSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('field'),
      Type.Literal('comment'),
      Type.Literal('history'),
      Type.Literal('answer'),
    ]),
    ref: Type.String(),
  },
  objectOptions,
);
export type ImportedSectionSource = Static<typeof ImportedSectionSourceSchema>;

const ImportedSectionValueSchema = Type.Object(
  {
    value: StudioSectionValueSchema,
    sources: Type.Array(ImportedSectionSourceSchema, { minItems: 1 }),
  },
  objectOptions,
);

const ticketSpecShared = {
  schema: TicketSchemaIdSchema,
  flavour: TicketFlavourRefSchema,
  target: TicketSpecTargetSchema,
  title: Type.String(),
  references: Type.Array(TicketReferenceSchema),
  classification: ClassificationSchema,
};

export const StudioTicketSpec = Type.Object(
  {
    ...ticketSpecShared,
    draftId: UuidSchema,
    origin: Type.Literal('studio'),
    sections: Type.Record(Type.String(), StudioSectionValueSchema),
  },
  objectOptions,
);
export type StudioTicketSpec = Static<typeof StudioTicketSpec>;

export const ImportedTicketSpec = Type.Object(
  {
    ...ticketSpecShared,
    origin: Type.Literal('imported'),
    source: Type.Object(
      {
        issue: Type.String(),
        snapshot: Type.String(),
      },
      objectOptions,
    ),
    sections: Type.Record(Type.String(), ImportedSectionValueSchema),
  },
  objectOptions,
);
export type ImportedTicketSpec = Static<typeof ImportedTicketSpec>;

export const TicketSpec = Type.Union([StudioTicketSpec, ImportedTicketSpec]);
export type TicketSpec = Static<typeof TicketSpec>;
