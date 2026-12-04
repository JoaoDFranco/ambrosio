// SPDX-License-Identifier: Apache-2.0
// Revision-bound learning cards, lesson candidates and digest questions.

import { Type, type Static } from '@sinclair/typebox';

import { CursorPage, Iso8601Schema, ProblemDetailsSchema, UuidSchema } from '../../common';
import { LessonCandidateStatusSchema, LessonCandidateV2Schema } from '../../v2/lesson-candidate-v2';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

/** A due card as shown before recall: the scope and a blanked assertion, never the answer. */
export const DueCardFrontSchema = Type.Object(
  {
    id: UuidSchema,
    unitRef: Type.String({ pattern: '^.+@r[1-9][0-9]*$' }),
    scope: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    front: Type.String({ minLength: 1 }),
    dueAt: Iso8601Schema,
    suspended: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type DueCardFront = Static<typeof DueCardFrontSchema>;

export const DueCardFrontsResponse = Type.Object(
  { items: Type.Array(DueCardFrontSchema) },
  objectOptions,
);
export type DueCardFrontsResponse = Static<typeof DueCardFrontsResponse>;

export const LearningCardIdParams = Type.Object({ id: UuidSchema }, objectOptions);
export type LearningCardIdParams = Static<typeof LearningCardIdParams>;

export const RecallCardResponse = Type.Object(
  {
    id: UuidSchema,
    unitRef: Type.String({ pattern: '^.+@r[1-9][0-9]*$' }),
    front: Type.String({ minLength: 1 }),
    back: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type RecallCardResponse = Static<typeof RecallCardResponse>;

export const CardReviewResponse = Type.Object(
  { id: UuidSchema, nextDueAt: Iso8601Schema },
  objectOptions,
);
export type CardReviewResponse = Static<typeof CardReviewResponse>;

export const LessonCandidatesQuery = Type.Object(
  {
    status: Type.Optional(LessonCandidateStatusSchema),
    cursor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  objectOptions,
);
export type LessonCandidatesQuery = Static<typeof LessonCandidatesQuery>;

export const LessonCandidateListResponse = CursorPage(LessonCandidateV2Schema);
export type LessonCandidateListResponse = Static<typeof LessonCandidateListResponse>;

export const DigestIdParams = Type.Object({ id: UuidSchema }, objectOptions);
export type DigestIdParams = Static<typeof DigestIdParams>;

export const DigestQuestionsResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          scope: Type.String({ minLength: 1 }),
          text: Type.String({ minLength: 1 }),
          audience: Type.Union([Type.Literal('owner'), Type.Literal('colleague')]),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type DigestQuestionsResponse = Static<typeof DigestQuestionsResponse>;

export const LEARNING_V2_ROUTES = [
  {
    method: 'POST',
    path: '/learning-cards/{id}/recall',
    params: LearningCardIdParams,
    response: RecallCardResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/lesson-candidates',
    query: LessonCandidatesQuery,
    response: LessonCandidateListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/digests/{id}/questions',
    params: DigestIdParams,
    response: DigestQuestionsResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
