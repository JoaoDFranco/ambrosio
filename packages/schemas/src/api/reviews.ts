// SPDX-License-Identifier: Apache-2.0
// PR intelligence, own reviews and colleague reviews API DTOs.

import { Type, type Static } from '@sinclair/typebox';

import {
  CursorPage,
  GitShaSchema,
  Iso8601Schema,
  PageQuerySchema,
  PrDependencyKindSchema,
  ProblemDetailsSchema,
  RepoNameSchema,
  Sha256RefSchema,
  UuidSchema,
} from '../common';
import { ColleagueReviewBrief, ReviewCommentDraft } from '../messages/colleague-review';
import { PrDependency, PrSnapshot } from '../messages/pr-snapshot';
import { ReviewFinding } from '../messages/review-finding';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

const PrRowIdSchema = Type.Integer({ minimum: 1 });

const PrRefSchema = Type.String({
  pattern: '^[^/\\s]+/[^#\\s]+#[1-9][0-9]*$',
});

const OWN_REVIEW_STATUSES = ['running', 'complete', 'failed', 'superseded'] as const;
const OwnReviewStatusSchema = Type.Union(OWN_REVIEW_STATUSES.map((value) => Type.Literal(value)));

const EXTERNAL_REVIEW_STATUSES = ['draft', 'ready', 'posted', 'abandoned'] as const;
const ExternalReviewStatusSchema = Type.Union(
  EXTERNAL_REVIEW_STATUSES.map((value) => Type.Literal(value)),
);

export const ListPrsQuery = PageQuerySchema;
export type ListPrsQuery = Static<typeof ListPrsQuery>;

export const PrListResponse = CursorPage(PrSnapshot);
export type PrListResponse = Static<typeof PrListResponse>;

export const PrParams = Type.Object(
  {
    id: PrRowIdSchema,
  },
  objectOptions,
);
export type PrParams = Static<typeof PrParams>;

export const PrResponse = Type.Object(
  {
    snapshot: PrSnapshot,
  },
  objectOptions,
);
export type PrResponse = Static<typeof PrResponse>;

export const PrGraphResponse = Type.Object(
  {
    nodes: Type.Array(PrSnapshot),
    edges: Type.Array(PrDependency),
  },
  objectOptions,
);
export type PrGraphResponse = Static<typeof PrGraphResponse>;

export const CreatePrDependencyRequest = Type.Union([
  Type.Object(
    {
      fromPr: PrRefSchema,
      kind: PrDependencyKindSchema,
      environment: Type.Optional(Type.String({ minLength: 1 })),
      toPr: PrRefSchema,
    },
    objectOptions,
  ),
  Type.Object(
    {
      fromPr: PrRefSchema,
      kind: PrDependencyKindSchema,
      environment: Type.Optional(Type.String({ minLength: 1 })),
      gate: Type.String({ minLength: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      fromPr: PrRefSchema,
      kind: PrDependencyKindSchema,
      environment: Type.Optional(Type.String({ minLength: 1 })),
      toPr: PrRefSchema,
      gate: Type.String({ minLength: 1 }),
    },
    objectOptions,
  ),
]);
export type CreatePrDependencyRequest = Static<typeof CreatePrDependencyRequest>;

export const PrDependencyParams = Type.Object({ id: PrRowIdSchema }, objectOptions);
export type PrDependencyParams = Static<typeof PrDependencyParams>;

export const PrReviewParams = Type.Object(
  {
    id: PrRowIdSchema,
  },
  objectOptions,
);
export type PrReviewParams = Static<typeof PrReviewParams>;

export const StartReviewRequest = Type.Object({}, objectOptions);
export type StartReviewRequest = Static<typeof StartReviewRequest>;

export const ReviewParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ReviewParams = Static<typeof ReviewParams>;

export const ReviewResponse = Type.Object(
  {
    id: UuidSchema,
    prId: PrRowIdSchema,
    headSha: GitShaSchema,
    status: OwnReviewStatusSchema,
  },
  objectOptions,
);
export type ReviewResponse = Static<typeof ReviewResponse>;

export const FindingListResponse = Type.Object(
  {
    items: Type.Array(ReviewFinding),
  },
  objectOptions,
);
export type FindingListResponse = Static<typeof FindingListResponse>;

export const FindingParams = Type.Object({ id: UuidSchema }, objectOptions);
export type FindingParams = Static<typeof FindingParams>;

export const FindingVerdictRequest = Type.Object(
  {
    verdict: Type.Union([
      Type.Literal('accepted'),
      Type.Literal('false_positive'),
      Type.Literal('pre_existing'),
      Type.Literal('handled_in_stack'),
    ]),
    reason: Type.Optional(Type.String()),
    headSha: GitShaSchema,
  },
  objectOptions,
);
export type FindingVerdictRequest = Static<typeof FindingVerdictRequest>;

export const CreateReviewInstructionRequest = Type.Object(
  {
    body: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CreateReviewInstructionRequest = Static<typeof CreateReviewInstructionRequest>;

export const PostOwnReviewRequest = Type.Object(
  {
    headSha: GitShaSchema,
    findingIds: Type.Array(UuidSchema),
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PostOwnReviewRequest = Static<typeof PostOwnReviewRequest>;

export const CreateExternalReviewRequest = Type.Union([
  Type.Object(
    {
      url: Type.String({ minLength: 1 }),
      brief: ColleagueReviewBrief,
    },
    objectOptions,
  ),
  Type.Object(
    {
      repo: RepoNameSchema,
      number: Type.Integer({ minimum: 1 }),
      brief: ColleagueReviewBrief,
    },
    objectOptions,
  ),
]);
export type CreateExternalReviewRequest = Static<typeof CreateExternalReviewRequest>;

export const ExternalReviewResponse = Type.Object(
  {
    id: UuidSchema,
    prId: PrRowIdSchema,
    headSha: GitShaSchema,
    brief: ColleagueReviewBrief,
    status: ExternalReviewStatusSchema,
  },
  objectOptions,
);
export type ExternalReviewResponse = Static<typeof ExternalReviewResponse>;

export const ListExternalReviewsQuery = PageQuerySchema;
export type ListExternalReviewsQuery = Static<typeof ListExternalReviewsQuery>;

export const ExternalReviewListResponse = CursorPage(ExternalReviewResponse);
export type ExternalReviewListResponse = Static<typeof ExternalReviewListResponse>;

export const ExternalReviewParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ExternalReviewParams = Static<typeof ExternalReviewParams>;

const TriageDecisionSchema = Type.Union([
  Type.Literal('post'),
  Type.Literal('edit'),
  Type.Literal('private'),
  Type.Literal('drop'),
]);

export const TriageExternalReviewRequest = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          findingId: UuidSchema,
          decision: TriageDecisionSchema,
          note: Type.Optional(Type.String()),
        },
        objectOptions,
      ),
      { minItems: 1 },
    ),
  },
  objectOptions,
);
export type TriageExternalReviewRequest = Static<typeof TriageExternalReviewRequest>;

export const AddReviewNoteRequest = Type.Object(
  {
    body: Type.String({ minLength: 1 }),
    findingId: Type.Optional(UuidSchema),
    path: Type.Optional(Type.String({ minLength: 1 })),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  objectOptions,
);
export type AddReviewNoteRequest = Static<typeof AddReviewNoteRequest>;

export const DraftExternalReviewCommentsRequest = Type.Object(
  {
    drafts: Type.Array(ReviewCommentDraft),
  },
  objectOptions,
);
export type DraftExternalReviewCommentsRequest = Static<typeof DraftExternalReviewCommentsRequest>;

export const ReviewDraftsResponse = Type.Object(
  {
    drafts: Type.Array(ReviewCommentDraft),
    payloadHash: Sha256RefSchema,
  },
  objectOptions,
);
export type ReviewDraftsResponse = Static<typeof ReviewDraftsResponse>;

export const PostExternalReviewRequest = Type.Object(
  {
    headSha: GitShaSchema,
    payloadHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PostExternalReviewRequest = Static<typeof PostExternalReviewRequest>;

export const FollowUpListResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          threadId: Type.String({ minLength: 1 }),
          commentId: Type.Integer({ minimum: 1 }),
          path: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
          line: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
          body: Type.String(),
          author: Type.String({ minLength: 1 }),
          postedAt: Iso8601Schema,
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type FollowUpListResponse = Static<typeof FollowUpListResponse>;

export const PostReviewReplyRequest = Type.Object(
  {
    headSha: GitShaSchema,
    payloadHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PostReviewReplyRequest = Static<typeof PostReviewReplyRequest>;

export const ReviewReplyParams = Type.Object(
  {
    id: UuidSchema,
    draftId: UuidSchema,
  },
  objectOptions,
);
export type ReviewReplyParams = Static<typeof ReviewReplyParams>;

export const REVIEWS_ROUTES = [
  {
    method: 'GET',
    path: '/prs',
    query: ListPrsQuery,
    response: PrListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/prs/{id}',
    params: PrParams,
    response: PrResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/pr-graph',
    response: PrGraphResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/pr-dependencies',
    body: CreatePrDependencyRequest,
    response: PrDependency,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/pr-dependencies/{id}',
    params: PrDependencyParams,
    response: Type.Null(),
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/prs/{id}/reviews',
    params: PrParams,
    body: StartReviewRequest,
    response: ReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/reviews/{id}',
    params: ReviewParams,
    response: ReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/reviews/{id}/findings',
    params: ReviewParams,
    response: FindingListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/findings/{id}/verdict',
    params: FindingParams,
    body: FindingVerdictRequest,
    response: ReviewFinding,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/reviews/{id}/instructions',
    params: ReviewParams,
    body: CreateReviewInstructionRequest,
    response: ReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/reviews/{id}/post',
    params: ReviewParams,
    body: PostOwnReviewRequest,
    response: ReviewResponse,
    approvalAction: 'github.review.own',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews',
    body: CreateExternalReviewRequest,
    response: ExternalReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/external-reviews',
    query: ListExternalReviewsQuery,
    response: ExternalReviewListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/external-reviews/{id}',
    params: ExternalReviewParams,
    response: ExternalReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews/{id}/triage',
    params: ExternalReviewParams,
    body: TriageExternalReviewRequest,
    response: ExternalReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews/{id}/notes',
    params: ExternalReviewParams,
    body: AddReviewNoteRequest,
    response: ExternalReviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews/{id}/drafts',
    params: ExternalReviewParams,
    body: DraftExternalReviewCommentsRequest,
    response: ReviewDraftsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews/{id}/post',
    params: ExternalReviewParams,
    body: PostExternalReviewRequest,
    response: ExternalReviewResponse,
    approvalAction: 'github.review.colleague',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/external-reviews/{id}/follow-ups',
    params: ExternalReviewParams,
    response: FollowUpListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/external-reviews/{id}/replies/{draftId}/post',
    params: ReviewReplyParams,
    body: PostReviewReplyRequest,
    response: ExternalReviewResponse,
    approvalAction: 'github.review.colleague',
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
