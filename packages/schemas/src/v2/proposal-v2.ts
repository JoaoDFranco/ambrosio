// SPDX-License-Identifier: Apache-2.0
// Proposal v2: a reviewable change bound to a base revision, a payload hash and the live
// code or schema state it was judged against.

import { Type, type Static } from '@sinclair/typebox';

import { Sha256RefSchema, UuidSchema } from '../common';
import { PROPOSAL_KINDS, RISK_CLASSES } from '../messages/proposal';

const objectOptions = { additionalProperties: false as const };

export const PROPOSAL_OPS_V2 = [
  'ADD',
  'UPDATE',
  'NOOP',
  'DEPRECATE',
  'LINK',
  'MERGE',
  'SPLIT',
  'MOVE',
  'CORROBORATE',
  'SUPERSEDE',
  'CONTEST',
] as const;
export type ProposalOpV2 = (typeof PROPOSAL_OPS_V2)[number];
export const ProposalOpV2Schema = Type.Union(PROPOSAL_OPS_V2.map((value) => Type.Literal(value)));

export const AUTHORITY_CLASSES = [
  'code',
  'test',
  'schema',
  'pr',
  'document',
  'decision-record',
  'meeting',
  'ticket',
  'chat',
  'run',
  'synthetic',
] as const;
export type AuthorityClass = (typeof AUTHORITY_CLASSES)[number];
export const AuthorityClassSchema = Type.Union(
  AUTHORITY_CLASSES.map((value) => Type.Literal(value)),
);

/**
 * The hex part is the SHA-256 content hash of the latest ingested source of a code or test kind
 * (or the schema hash); the prefix names the kind and is not a git object id.
 */
export const GroundTruthShaSchema = Type.String({
  pattern: '^(git:[0-9a-f]{40,64}|ddl:sha256:[0-9a-f]{64})$',
});
export type GroundTruthSha = Static<typeof GroundTruthShaSchema>;

export const ProposalValidationSchema = Type.Object(
  {
    schemaOk: Type.Boolean(),
    citationSpansOk: Type.Boolean(),
    classificationOk: Type.Boolean(),
    scopeOk: Type.Boolean(),
    flags: Type.Array(Type.String()),
  },
  objectOptions,
);
export type ProposalValidation = Static<typeof ProposalValidationSchema>;

const RiskClassSchema = Type.Union(RISK_CLASSES.map((value) => Type.Literal(value)));

export const ADAPTATION_LOCI = ['external-state', 'in-context', 'parametric'] as const;
export type AdaptationLocus = (typeof ADAPTATION_LOCI)[number];
const AdaptationLocusSchema = Type.Union(ADAPTATION_LOCI.map((value) => Type.Literal(value)));

const proposalV2Shared = {
  id: UuidSchema,
  workspaceId: UuidSchema,
  op: ProposalOpV2Schema,
  target: Type.Object(
    {
      unitId: Type.Union([UuidSchema, Type.Null()]),
      unitKey: Type.Union([Type.String(), Type.Null()]),
    },
    objectOptions,
  ),
  baseRev: Type.Integer({ minimum: 0 }),
  payload: Type.Unknown(),
  payloadHash: Sha256RefSchema,
  groundTruthSha: Type.Optional(GroundTruthShaSchema),
  authorityClass: AuthorityClassSchema,
  validation: ProposalValidationSchema,
  riskClass: RiskClassSchema,
  adaptationLocus: AdaptationLocusSchema,
  version: Type.Integer({ minimum: 1 }),
  supersedesProposalId: Type.Union([UuidSchema, Type.Null()]),
  flags: Type.Array(Type.String()),
};

const KU_PROPOSAL_KINDS = PROPOSAL_KINDS.filter((kind) => kind.startsWith('ku_'));
const OTHER_PROPOSAL_KINDS = PROPOSAL_KINDS.filter((kind) => !kind.startsWith('ku_'));

/** An `ADD` proposal has base revision 0 and every other operation has a positive one; checked in the domain. */
export const ProposalV2Schema = Type.Union([
  Type.Object(
    {
      ...proposalV2Shared,
      kind: Type.Union(KU_PROPOSAL_KINDS.map((value) => Type.Literal(value))),
      originKeys: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...proposalV2Shared,
      kind: Type.Union(OTHER_PROPOSAL_KINDS.map((value) => Type.Literal(value))),
      originKeys: Type.Array(Type.String({ minLength: 1 })),
    },
    objectOptions,
  ),
]);
export type ProposalV2 = Static<typeof ProposalV2Schema>;

export const VERIFICATION_VERDICTS = ['entailed', 'partial', 'conflict', 'baseless'] as const;
export type VerificationVerdict = (typeof VERIFICATION_VERDICTS)[number];

export const VerificationVerdictV2Schema = Type.Object(
  {
    proposalId: UuidSchema,
    verdict: Type.Union(VERIFICATION_VERDICTS.map((value) => Type.Literal(value))),
    judgeProfile: Type.String({ minLength: 1 }),
    modelFamily: Type.String({ minLength: 1 }),
    evidenceIds: Type.Array(UuidSchema),
  },
  objectOptions,
);
export type VerificationVerdictV2 = Static<typeof VerificationVerdictV2Schema>;
