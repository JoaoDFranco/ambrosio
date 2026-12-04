// SPDX-License-Identifier: Apache-2.0
// Review finding message. Findings bind to the head SHA and policy version so they go stale on
// new commits.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, Sha256RefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const REVIEW_DIMENSIONS = [
  'ticket-conformance',
  'correctness',
  'behaviour-preservation',
  'tests-fidelity',
  'error-handling',
  'security-privacy',
  'data-migrations',
  'performance',
  'rollout-flags',
  'conventions-taste',
  'design-maintainability',
  'docs-sync',
  'observability',
  'policy-compliance',
] as const;
export type ReviewDimension = (typeof REVIEW_DIMENSIONS)[number];
const ReviewDimensionSchema = Type.Union(REVIEW_DIMENSIONS.map((value) => Type.Literal(value)));

/** Default chosen: severities align with the review buckets; there is no separate blocker tier. */
export const FINDING_SEVERITIES = ['important', 'nit', 'pre_existing'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
const FindingSeveritySchema = Type.Union(FINDING_SEVERITIES.map((value) => Type.Literal(value)));

export const FINDING_STATUSES = ['open', 'verified', 'dropped', 'stale'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const HUMAN_VERDICTS = [
  'accepted',
  'false_positive',
  'pre_existing',
  'handled_in_stack',
] as const;
export type HumanVerdict = (typeof HUMAN_VERDICTS)[number];
const HumanVerdictSchema = Type.Union(HUMAN_VERDICTS.map((value) => Type.Literal(value)));

const FindingReferenceSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const FindingLocationSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    startLine: Type.Integer({ minimum: 1 }),
    endLine: Type.Integer({ minimum: 1 }),
  },
  objectOptions,
);

const VerifierSchema = Type.Object(
  {
    votes: Type.Integer({ minimum: 0 }),
    agree: Type.Integer({ minimum: 0 }),
    checkedBy: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);

const reviewFindingCore = {
  fingerprint: Sha256RefSchema,
  round: Type.Integer({ minimum: 1 }),
  headSha: GitShaSchema,
  policyVersion: Type.String({ minLength: 1 }),
  dimension: ReviewDimensionSchema,
  severity: FindingSeveritySchema,
  class: Type.String({ minLength: 1 }),
  location: FindingLocationSchema,
  claim: Type.String({ minLength: 1 }),
  scenario: Type.String({ minLength: 1 }),
  references: Type.Array(FindingReferenceSchema),
  humanVerdict: Type.Union([HumanVerdictSchema, Type.Null()]),
};

/** Verifier is optional while open or stale; required for verified and dropped. */
export const ReviewFinding = Type.Union([
  Type.Object(
    {
      ...reviewFindingCore,
      status: Type.Union([Type.Literal('open'), Type.Literal('stale')]),
      verifier: Type.Optional(VerifierSchema),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...reviewFindingCore,
      status: Type.Literal('verified'),
      verifier: VerifierSchema,
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...reviewFindingCore,
      status: Type.Literal('dropped'),
      verifier: VerifierSchema,
    },
    objectOptions,
  ),
]);
export type ReviewFinding = Static<typeof ReviewFinding>;
