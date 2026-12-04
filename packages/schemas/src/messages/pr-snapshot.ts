// SPDX-License-Identifier: Apache-2.0
// PR snapshot and dependency edges.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, PrDependencyKindSchema, RepoNameSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const PR_STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;
export type PrStateEnum = (typeof PR_STATES)[number];
const PrStateEnumSchema = Type.Union(PR_STATES.map((value) => Type.Literal(value)));

export const PR_MERGEABLE = ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] as const;
export type PrMergeable = (typeof PR_MERGEABLE)[number];
const PrMergeableSchema = Type.Union(PR_MERGEABLE.map((value) => Type.Literal(value)));

export const PR_MERGE_STATE_STATUSES = [
  'BEHIND',
  'BLOCKED',
  'CLEAN',
  'DIRTY',
  'DRAFT',
  'HAS_HOOKS',
  'UNKNOWN',
  'UNSTABLE',
] as const;
export type PrMergeStateStatus = (typeof PR_MERGE_STATE_STATUSES)[number];
const PrMergeStateStatusSchema = Type.Union(
  PR_MERGE_STATE_STATUSES.map((value) => Type.Literal(value)),
);

export const PR_REVIEW_DECISIONS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'] as const;
export type PrReviewDecision = (typeof PR_REVIEW_DECISIONS)[number];
const PrReviewDecisionSchema = Type.Union(PR_REVIEW_DECISIONS.map((value) => Type.Literal(value)));

export const PR_CI_STATES = ['pending', 'failing', 'passing'] as const;
export type PrCiState = (typeof PR_CI_STATES)[number];
const PrCiStateSchema = Type.Union(PR_CI_STATES.map((value) => Type.Literal(value)));

const PrCiFailingCheckSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    excerpt: Type.String(),
  },
  objectOptions,
);

const PrCiSchema = Type.Object(
  {
    state: PrCiStateSchema,
    failing: Type.Array(PrCiFailingCheckSchema),
  },
  objectOptions,
);

export const PrState = Type.Object(
  {
    repo: RepoNameSchema,
    number: Type.Integer({ minimum: 1 }),
    title: Type.String(),
    createdAt: Iso8601Schema,
    authoredByAgent: Type.Boolean(),
    state: PrStateEnumSchema,
    draft: Type.Boolean(),
    mergeable: PrMergeableSchema,
    mergeStateStatus: PrMergeStateStatusSchema,
    reviewDecision: Type.Union([PrReviewDecisionSchema, Type.Null()]),
    ci: PrCiSchema,
    unresolvedThreads: Type.Integer({ minimum: 0 }),
    ticketKeys: Type.Array(Type.String()),
    workItemExternalKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  objectOptions,
);
export type PrState = Static<typeof PrState>;

export const PR_DEPENDENCY_SOURCES = ['inferred', 'agent_plan', 'body_marker', 'human'] as const;
export type PrDependencySource = (typeof PR_DEPENDENCY_SOURCES)[number];
const PrDependencySourceSchema = Type.Union(
  PR_DEPENDENCY_SOURCES.map((value) => Type.Literal(value)),
);

export const PR_DEPENDENCY_STATUSES = ['open', 'satisfied', 'dismissed'] as const;
export type PrDependencyStatus = (typeof PR_DEPENDENCY_STATUSES)[number];
const PrDependencyStatusSchema = Type.Union(
  PR_DEPENDENCY_STATUSES.map((value) => Type.Literal(value)),
);

const PrRefSchema = Type.String({
  pattern: '^[^/\\s]+/[^#\\s]+#[1-9][0-9]*$',
});

const prDependencyCore = {
  kind: PrDependencyKindSchema,
  environment: Type.Optional(Type.String({ minLength: 1 })),
  source: PrDependencySourceSchema,
  status: PrDependencyStatusSchema,
};

export const PrDependency = Type.Union([
  Type.Object(
    {
      ...prDependencyCore,
      to: PrRefSchema,
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...prDependencyCore,
      gate: Type.String({ minLength: 1 }),
      to: Type.Optional(PrRefSchema),
    },
    objectOptions,
  ),
]);
export type PrDependency = Static<typeof PrDependency>;

export const PrSnapshot = Type.Object(
  {
    pr: PrState,
    dependencies: Type.Array(PrDependency),
    blockedBy: Type.Array(Type.String()),
  },
  objectOptions,
);
export type PrSnapshot = Static<typeof PrSnapshot>;
