// SPDX-License-Identifier: Apache-2.0
// Retrospectives, study planner, digests, learning cards, dream runs and metrics API DTOs.

import { Type, type Static } from '@sinclair/typebox';

import {
  CursorPage,
  Iso8601Schema,
  PageQuerySchema,
  ProblemDetailsSchema,
  UuidSchema,
} from '../common';
import { DreamProposal, DreamRunReport } from '../messages/dream-report';
import { DIGEST_SECTION_KEYS } from '../messages/digest';
import { REVIEW_DIMENSIONS } from '../messages/review-finding';
import type { ApiRoute } from './session';
import { CardReviewResponse, DueCardFrontsResponse } from './v2/learning-v2';

const objectOptions = { additionalProperties: false as const };

const DigestKindSchema = Type.Union([
  Type.Literal('overnight'),
  Type.Literal('daily'),
  Type.Literal('weekly'),
]);

const digestSectionItemSchema = Type.Object(
  {
    ref: Type.String({ minLength: 1 }),
    summary: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

function digestSectionSchemaForKind<K extends keyof typeof DIGEST_SECTION_KEYS>(kind: K) {
  const keys = DIGEST_SECTION_KEYS[kind];
  return Type.Object(
    {
      key: Type.Union(keys.map((value) => Type.Literal(value))),
      items: Type.Array(digestSectionItemSchema),
    },
    objectOptions,
  );
}

const OvernightDigestEntrySchema = Type.Object(
  {
    id: UuidSchema,
    kind: Type.Literal('overnight'),
    period: Type.String({ minLength: 1 }),
    sections: Type.Array(digestSectionSchemaForKind('overnight')),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

const DailyDigestEntrySchema = Type.Object(
  {
    id: UuidSchema,
    kind: Type.Literal('daily'),
    period: Type.String({ minLength: 1 }),
    sections: Type.Array(digestSectionSchemaForKind('daily')),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

const WeeklyDigestEntrySchema = Type.Object(
  {
    id: UuidSchema,
    kind: Type.Literal('weekly'),
    period: Type.String({ minLength: 1 }),
    sections: Type.Array(digestSectionSchemaForKind('weekly')),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

const DigestEntrySchema = Type.Union([
  OvernightDigestEntrySchema,
  DailyDigestEntrySchema,
  WeeklyDigestEntrySchema,
]);

const RETROSPECTIVE_STATUSES = ['draft', 'in_review', 'decided'] as const;
const RetrospectiveStatusSchema = Type.Union(
  RETROSPECTIVE_STATUSES.map((value) => Type.Literal(value)),
);

const RetrospectiveSummarySchema = Type.Object(
  {
    id: UuidSchema,
    workItemId: UuidSchema,
    status: RetrospectiveStatusSchema,
    summary: Type.String(),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

export const RetrospectiveListResponse = CursorPage(RetrospectiveSummarySchema);
export type RetrospectiveListResponse = Static<typeof RetrospectiveListResponse>;

export const RetrospectiveParams = Type.Object({ id: UuidSchema }, objectOptions);
export type RetrospectiveParams = Static<typeof RetrospectiveParams>;

export const DecideRetrospectiveRequest = Type.Object(
  {
    decision: Type.String({ minLength: 1 }),
    reflections: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type DecideRetrospectiveRequest = Static<typeof DecideRetrospectiveRequest>;

const StudyItemSchema = Type.Object(
  {
    id: UuidSchema,
    topicKey: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    resourceKind: Type.Union([
      Type.Literal('brain'),
      Type.Literal('slab'),
      Type.Literal('book'),
      Type.Literal('paper'),
      Type.Literal('course'),
      Type.Literal('code'),
    ]),
    status: Type.Union([
      Type.Literal('suggested'),
      Type.Literal('accepted'),
      Type.Literal('in_progress'),
      Type.Literal('done'),
      Type.Literal('dismissed'),
    ]),
    reason: Type.Optional(Type.String()),
  },
  objectOptions,
);

export const StudyItemListResponse = CursorPage(StudyItemSchema);
export type StudyItemListResponse = Static<typeof StudyItemListResponse>;

const LearningTopicSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    level: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const LearningTopicListResponse = Type.Object(
  {
    items: Type.Array(LearningTopicSchema),
  },
  objectOptions,
);
export type LearningTopicListResponse = Static<typeof LearningTopicListResponse>;

export const ListDigestsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        kind: DigestKindSchema,
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListDigestsQuery = Static<typeof ListDigestsQuery>;

export const DigestListResponse = CursorPage(DigestEntrySchema);
export type DigestListResponse = Static<typeof DigestListResponse>;

export const DueLearningCardsResponse = DueCardFrontsResponse;
export type DueLearningCardsResponse = Static<typeof DueLearningCardsResponse>;

export const LearningCardParams = Type.Object({ id: UuidSchema }, objectOptions);
export type LearningCardParams = Static<typeof LearningCardParams>;

export const ReviewLearningCardRequest = Type.Object(
  {
    rating: Type.Union([
      Type.Literal('again'),
      Type.Literal('hard'),
      Type.Literal('good'),
      Type.Literal('easy'),
    ]),
  },
  objectOptions,
);
export type ReviewLearningCardRequest = Static<typeof ReviewLearningCardRequest>;

const DREAM_RUN_STATUSES = [
  'running',
  'completed',
  'budget_stopped',
  'failed',
  'cancelled',
] as const;
const DreamRunStatusSchema = Type.Union(DREAM_RUN_STATUSES.map((value) => Type.Literal(value)));

const DreamRunSummarySchema = Type.Object(
  {
    id: UuidSchema,
    status: DreamRunStatusSchema,
    startedAt: Iso8601Schema,
    mode: Type.Optional(
      Type.Union([
        Type.Literal('wake_catchup'),
        Type.Literal('manual'),
        Type.Literal('cloud_worker'),
      ]),
    ),
    shadow: Type.Optional(Type.Boolean()),
    checkpoints: Type.Optional(
      Type.Array(
        Type.Object(
          {
            stage: Type.Integer({ minimum: 1, maximum: 7 }),
            committedAt: Iso8601Schema,
          },
          objectOptions,
        ),
      ),
    ),
    proposals: Type.Optional(Type.Array(DreamProposal)),
  },
  objectOptions,
);

export const DreamRunListResponse = CursorPage(DreamRunSummarySchema);
export type DreamRunListResponse = Static<typeof DreamRunListResponse>;

export const StartDreamRunRequest = Type.Object({}, objectOptions);
export type StartDreamRunRequest = Static<typeof StartDreamRunRequest>;

export const DreamRunResponse = Type.Object(
  {
    id: UuidSchema,
    report: DreamRunReport,
  },
  objectOptions,
);
export type DreamRunResponse = Static<typeof DreamRunResponse>;

const falsePositiveRateProperties = REVIEW_DIMENSIONS.reduce(
  (properties, dimension) => {
    properties[dimension] = Type.Optional(Type.Number({ minimum: 0, maximum: 1 }));
    return properties;
  },
  {} as {
    [K in (typeof REVIEW_DIMENSIONS)[number]]: ReturnType<typeof Type.Optional>;
  },
);

const FalsePositiveRatePerLensSchema = Type.Object(falsePositiveRateProperties, objectOptions);

export const MetricsResponse = Type.Object(
  {
    definitionOfReadyFirstTryShare: Type.Number({ minimum: 0, maximum: 1 }),
    reviewRoundsPerPr: Type.Number({ minimum: 0 }),
    findingAcceptanceShare: Type.Number({ minimum: 0, maximum: 1 }),
    falsePositiveRatePerLens: FalsePositiveRatePerLensSchema,
    claimsWithReferencesShare: Type.Number({ minimum: 0, maximum: 1 }),
    unitProposalAcceptanceRate: Type.Number({ minimum: 0, maximum: 1 }),
    staleUnitCount: Type.Integer({ minimum: 0 }),
    knowledgeGapsOpened: Type.Integer({ minimum: 0 }),
    knowledgeGapsClosed: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type MetricsResponse = Static<typeof MetricsResponse>;

export const LEARNING_ROUTES = [
  {
    method: 'GET',
    path: '/retrospectives',
    query: PageQuerySchema,
    response: RetrospectiveListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/retrospectives/{id}/decision',
    params: RetrospectiveParams,
    body: DecideRetrospectiveRequest,
    response: RetrospectiveSummarySchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/study-items',
    query: PageQuerySchema,
    response: StudyItemListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/learning-topics',
    response: LearningTopicListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/digests',
    query: ListDigestsQuery,
    response: DigestListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/learning-cards/due',
    response: DueLearningCardsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/learning-cards/{id}/review',
    params: LearningCardParams,
    body: ReviewLearningCardRequest,
    response: CardReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/dream-runs',
    query: PageQuerySchema,
    response: DreamRunListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/dream-runs',
    body: StartDreamRunRequest,
    response: DreamRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/metrics',
    response: MetricsResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
