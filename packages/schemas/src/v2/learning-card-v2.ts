// SPDX-License-Identifier: Apache-2.0
// Learning card v2: an active-recall card bound to one revision of a knowledge unit.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

/** Cards only ever ask the learner to recall; there is no passive re-read mode. */
export const CARD_MODES = ['active-recall'] as const;
export type CardMode = (typeof CARD_MODES)[number];
export const CardModeSchema = Type.Union(CARD_MODES.map((value) => Type.Literal(value)));

export const FsrsStateSchema = Type.Object(
  {
    due: Iso8601Schema,
    stability: Type.Number(),
    difficulty: Type.Number(),
    elapsed_days: Type.Number(),
    scheduled_days: Type.Number(),
    reps: Type.Integer({ minimum: 0 }),
    lapses: Type.Integer({ minimum: 0 }),
    state: Type.Integer({ minimum: 0, maximum: 3 }),
    last_review: Type.Optional(Iso8601Schema),
  },
  objectOptions,
);
export type FsrsStateShape = Static<typeof FsrsStateSchema>;

export const LearningCardV2Schema = Type.Object(
  {
    id: UuidSchema,
    unitKey: Type.String({ minLength: 1 }),
    revision: Type.Integer({ minimum: 1 }),
    unitRevisionId: UuidSchema,
    studyProjectSlug: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    front: Type.String({ minLength: 1 }),
    back: Type.String({ minLength: 1 }),
    fsrsState: FsrsStateSchema,
    dueAt: Iso8601Schema,
    suspendedAt: Type.Union([Iso8601Schema, Type.Null()]),
    successorOf: Type.Union([UuidSchema, Type.Null()]),
  },
  objectOptions,
);
export type LearningCardV2 = Static<typeof LearningCardV2Schema>;
