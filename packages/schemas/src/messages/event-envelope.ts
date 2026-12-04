// SPDX-License-Identifier: Apache-2.0
// Domain event envelope. Event types mirror kernel EVENT_TYPES.

import { EVENT_TYPES } from '@ambrosio/kernel';
import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const EventTypeSchema = Type.Union(EVENT_TYPES.map((value) => Type.Literal(value)));
export type EventType = Static<typeof EventTypeSchema>;

export const EventEnvelope = Type.Object(
  {
    id: UuidSchema,
    type: EventTypeSchema,
    aggregate: Type.String({ minLength: 1 }),
    aggregateId: Type.String({ minLength: 1 }),
    occurredAt: Iso8601Schema,
    actor: Type.String({ minLength: 1 }),
    payload: Type.Unknown(),
  },
  objectOptions,
);
export type EventEnvelope = Static<typeof EventEnvelope>;
