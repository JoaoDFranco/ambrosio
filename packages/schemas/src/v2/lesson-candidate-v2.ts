// SPDX-License-Identifier: Apache-2.0
// Lesson candidate v2: a synthetic observation that promotes only with independent evidence.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const LESSON_SIGNAL_TYPES = ['test', 'ci', 'human', 'judge', 'heuristic'] as const;
export type LessonSignalType = (typeof LESSON_SIGNAL_TYPES)[number];
export const LessonSignalTypeSchema = Type.Union(LESSON_SIGNAL_TYPES.map((v) => Type.Literal(v)));

export const LESSON_CANDIDATE_STATUSES = ['open', 'promoted', 'archived'] as const;
export type LessonCandidateStatus = (typeof LESSON_CANDIDATE_STATUSES)[number];
export const LessonCandidateStatusSchema = Type.Union(
  LESSON_CANDIDATE_STATUSES.map((v) => Type.Literal(v)),
);

export const LessonCandidateV2Schema = Type.Object(
  {
    id: UuidSchema,
    trigger: Type.String({ minLength: 1 }),
    action: Type.String({ minLength: 1 }),
    observedOutcome: Type.String({ minLength: 1 }),
    limits: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    signalType: LessonSignalTypeSchema,
    authorityClass: Type.Literal('synthetic'),
    workItemIds: Type.Array(UuidSchema),
    positiveWorkItemIds: Type.Array(UuidSchema),
    episodeIds: Type.Array(UuidSchema),
    fromRetry: Type.Boolean(),
    passedHeldOutEval: Type.Boolean(),
    status: LessonCandidateStatusSchema,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type LessonCandidateV2 = Static<typeof LessonCandidateV2Schema>;
