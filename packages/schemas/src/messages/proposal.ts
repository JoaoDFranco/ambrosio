// SPDX-License-Identifier: Apache-2.0
// Knowledge and governance proposals. Status never includes applied; applying is a separate approved step.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const PROPOSAL_KINDS = [
  'ku_create',
  'ku_update',
  'ku_merge',
  'ku_deprecate',
  'relation',
  'skill_delta',
  'rubric_delta',
  'flavour_delta',
  'blueprint_delta',
  'eval_case',
  'doc_correction',
] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_OPS = [
  'ADD',
  'UPDATE',
  'NOOP',
  'DEPRECATE',
  'LINK',
  'MERGE',
  'SPLIT',
  'MOVE',
] as const;
export type ProposalOp = (typeof PROPOSAL_OPS)[number];
const ProposalOpSchema = Type.Union(PROPOSAL_OPS.map((value) => Type.Literal(value)));

export const PROPOSAL_STATUSES = ['open', 'accepted', 'rejected', 'superseded'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
const ProposalStatusSchema = Type.Union(PROPOSAL_STATUSES.map((value) => Type.Literal(value)));

export const RISK_CLASSES = ['A', 'B', 'C', 'D'] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];
const RiskClassSchema = Type.Union(RISK_CLASSES.map((value) => Type.Literal(value)));

const ProposalEvidenceSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    refs: Type.Array(Type.String()),
  },
  objectOptions,
);

const ProposalEvalSchema = Type.Object(
  {
    before: Type.Number(),
    after: Type.Number(),
    regressions: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);

const proposalExtensions = {
  op: Type.Optional(ProposalOpSchema),
  riskClass: Type.Optional(RiskClassSchema),
  dreamRunId: Type.Optional(Type.String({ minLength: 1 })),
};

const standardProposalCore = {
  target: Type.String({ minLength: 1 }),
  rationale: Type.String({ minLength: 1 }),
  evidence: Type.Array(ProposalEvidenceSchema, { minItems: 1 }),
  diff: Type.Optional(Type.String()),
  eval: Type.Optional(ProposalEvalSchema),
  status: ProposalStatusSchema,
  ...proposalExtensions,
};

export const Proposal = Type.Union([
  Type.Object(
    {
      kind: Type.Union(
        PROPOSAL_KINDS.filter((k) => k !== 'doc_correction').map((value) => Type.Literal(value)),
      ),
      ...standardProposalCore,
    },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('doc_correction'),
      sourceUri: Type.String({ minLength: 1 }),
      contradictedQuote: Type.String({ minLength: 1 }),
      evidenceSha: GitShaSchema,
      suggestedText: Type.String({ minLength: 1 }),
      ...standardProposalCore,
    },
    objectOptions,
  ),
]);
export type Proposal = Static<typeof Proposal>;
