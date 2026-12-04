// SPDX-License-Identifier: Apache-2.0
// Source events: append-only records of upstream deletion, correction and reclassification.

import { Type, type Static } from '@sinclair/typebox';

import { ClassificationSchema, Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const SOURCE_EVENT_KINDS = [
  'deleted',
  'corrected',
  'reclassified',
  'access_narrowed',
  'purged',
] as const;
export type SourceEventKind = (typeof SOURCE_EVENT_KINDS)[number];
export const SourceEventKindSchema = Type.Union(SOURCE_EVENT_KINDS.map((v) => Type.Literal(v)));

export const SOURCE_EVENT_ACTORS = ['owner', 'connector', 'system'] as const;
export type SourceEventActor = (typeof SOURCE_EVENT_ACTORS)[number];
export const SourceEventActorSchema = Type.Union(SOURCE_EVENT_ACTORS.map((v) => Type.Literal(v)));

export const SourceEventSchema = Type.Object(
  {
    id: UuidSchema,
    sourceId: Type.Union([UuidSchema, Type.Null()]),
    sourceKey: Type.String({ minLength: 1 }),
    kind: SourceEventKindSchema,
    newClassification: Type.Optional(ClassificationSchema),
    reason: Type.String({ minLength: 1 }),
    recordedAt: Iso8601Schema,
    actor: SourceEventActorSchema,
  },
  objectOptions,
);
export type SourceEvent = Static<typeof SourceEventSchema>;
