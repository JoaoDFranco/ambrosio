// SPDX-License-Identifier: Apache-2.0
// Colleague review wire shapes. Reviews posted on colleagues' PRs are COMMENT-only and carry
// the drafted-with-Ambrosio disclosure line.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, IdSchema, Sha256RefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const COLLEAGUE_REVIEW_DISCLOSURE = 'Drafted with Ambrosio, reviewed by me.' as const;

export const ColleagueReviewBrief = Type.Object(
  {
    focus: Type.Array(Type.String()),
    depth: Type.Union([Type.Literal('quick'), Type.Literal('standard'), Type.Literal('deep')]),
    tone: Type.String({ minLength: 1 }),
    commentBudget: Type.Integer({ minimum: 0 }),
    execution: Type.Union([Type.Literal('off'), Type.Literal('sandboxed')]),
  },
  objectOptions,
);
export type ColleagueReviewBrief = Static<typeof ColleagueReviewBrief>;

const ReviewCommentDraftPostEditCore = {
  finding: IdSchema,
  decision: Type.Union([Type.Literal('post'), Type.Literal('edit')]),
  path: Type.String({ minLength: 1 }),
  line: Type.Integer({ minimum: 1 }),
  side: Type.Union([Type.Literal('LEFT'), Type.Literal('RIGHT')]),
  body: Type.String(),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
};

export const ReviewCommentDraft = Type.Union([
  Type.Object(
    {
      ...ReviewCommentDraftPostEditCore,
      kind: Type.Literal('comment'),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...ReviewCommentDraftPostEditCore,
      kind: Type.Literal('reply'),
      inReplyToCommentId: Type.Integer({ minimum: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      finding: IdSchema,
      decision: Type.Literal('private'),
      note: Type.Optional(Type.String()),
    },
    objectOptions,
  ),
  Type.Object(
    {
      finding: IdSchema,
      decision: Type.Literal('drop'),
      note: Type.Optional(Type.String()),
    },
    objectOptions,
  ),
]);
export type ReviewCommentDraft = Static<typeof ReviewCommentDraft>;

const PostedReviewCommentSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    line: Type.Integer({ minimum: 1 }),
    side: Type.Union([Type.Literal('LEFT'), Type.Literal('RIGHT')]),
    start_line: Type.Optional(Type.Integer({ minimum: 1 })),
    body: Type.String(),
  },
  objectOptions,
);

export const PostedReviewPayload = Type.Object(
  {
    event: Type.Literal('COMMENT'),
    commit_id: GitShaSchema,
    body: Type.String(),
    comments: Type.Array(PostedReviewCommentSchema),
  },
  objectOptions,
);
export type PostedReviewPayload = Static<typeof PostedReviewPayload>;

export const ColleagueReview = Type.Object(
  {
    review: IdSchema,
    pr: Type.String({ minLength: 1 }),
    headSha: GitShaSchema,
    brief: ColleagueReviewBrief,
    drafts: Type.Array(ReviewCommentDraft),
    payload: PostedReviewPayload,
    payloadHash: Sha256RefSchema,
    approvalToken: Type.Union([Type.String(), Type.Null()]),
  },
  objectOptions,
);
export type ColleagueReview = Static<typeof ColleagueReview>;
