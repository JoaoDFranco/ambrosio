// SPDX-License-Identifier: Apache-2.0
// Reviewable knowledge proposals built from dedupe decisions or deprecate inputs.

import {
  appError,
  assertNever,
  err,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  Proposal,
  ProposalV2Schema,
  compileValidator,
  type AdaptationLocus,
  type AuthorityClass,
  type GroundTruthSha,
  type Proposal as ProposalMessage,
  type ProposalKind,
  type ProposalOp,
  type ProposalOpV2,
  type ProposalV2,
  type ProposalValidation,
  type RiskClass,
} from '@ambrosio/schemas';

import type { DokLevel } from './unit';
import type { DedupeDecision } from './dedupe';
import { isHumanActor, type EvidenceLocator } from './revision';

export type { ProposalOp };

export type ProposalEvidenceSpan = {
  readonly sourceId: string;
  readonly locator: EvidenceLocator;
  readonly quote: string | null;
  readonly stance: 'supports' | 'contradicts' | 'mentions';
};

export type ProposalCandidate = {
  readonly targetKey: string;
  readonly flavour: string;
  readonly statement: string;
  readonly dokLevel: DokLevel | null;
  readonly origin: 'human' | 'machine';
  readonly humanAuthorship: boolean;
  readonly rationale: string;
  readonly evidenceSpans: readonly ProposalEvidenceSpan[];
  readonly ingestMode?: 'form' | 'upload' | 'paste';
};

export type DeprecateProposalInput = {
  readonly op: 'DEPRECATE';
  readonly targetUnitKey: string;
  readonly origin: 'human' | 'machine';
  readonly humanAuthorship: boolean;
  readonly rationale: string;
  readonly evidenceSpans: readonly ProposalEvidenceSpan[];
  readonly producedBy: string;
};

export type BuildProposalFromDedupeInput = {
  readonly decision: DedupeDecision;
  readonly candidate: ProposalCandidate;
  readonly producedBy: string;
};

export type BuildProposalInput = BuildProposalFromDedupeInput | DeprecateProposalInput;

export type ReviewableProposal = {
  readonly proposal: ProposalMessage;
  readonly producedBy: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
};

const validateProposalMessage = compileValidator(Proposal);

function encodeEvidenceSpan(span: ProposalEvidenceSpan): { kind: string; refs: string[] } {
  return {
    kind: 'source-span',
    refs: [
      JSON.stringify({
        sourceId: span.sourceId,
        locator: span.locator,
        quote: span.quote,
        stance: span.stance,
      }),
    ],
  };
}

type AuthorshipClaim = {
  readonly origin: 'human' | 'machine';
  readonly humanAuthorship: boolean;
  readonly producedBy: string;
};

/** A claim of human origin counts only when the producing actor is itself human. */
function effectiveOrigin(claim: AuthorshipClaim): 'human' | 'machine' {
  return claim.origin === 'human' && isHumanActor(claim.producedBy) ? 'human' : 'machine';
}

function isHumanAuthored(claim: AuthorshipClaim): boolean {
  return claim.humanAuthorship && effectiveOrigin(claim) === 'human';
}

function evidenceForSchema(
  spans: readonly ProposalEvidenceSpan[],
  humanForm: boolean,
  producedBy: string,
): ProposalMessage['evidence'] {
  if (spans.length > 0) {
    return spans.map((span) => encodeEvidenceSpan(span));
  }
  if (humanForm) {
    return [{ kind: 'human-authorship', refs: [producedBy] }];
  }
  return [];
}

function validateMachineDepth(
  dokLevel: DokLevel | null,
  origin: 'human' | 'machine',
): Result<void, AppError> {
  if (origin !== 'machine') {
    return ok(undefined);
  }
  if (dokLevel === 3 || dokLevel === 4) {
    return err(
      appError(
        'invariant_violated',
        'machine candidates cannot propose canonical text at depth three or four',
      ),
    );
  }
  return ok(undefined);
}

function validateAuthorshipAndEvidence(
  spans: readonly ProposalEvidenceSpan[],
  humanForm: boolean,
): Result<void, AppError> {
  if (spans.length === 0 && !humanForm) {
    return err(
      appError('validation_failed', 'proposal requires evidence spans or human form authorship'),
    );
  }
  return ok(undefined);
}

function validateRationale(rationale: string): Result<void, AppError> {
  if (rationale.trim().length === 0) {
    return err(appError('validation_failed', 'proposal rationale is required'));
  }
  return ok(undefined);
}

function finalizeProposal(
  message: ProposalMessage,
  producedBy: string,
): Result<ReviewableProposal, AppError> {
  const validated = validateProposalMessage.validate(message);
  if (!validated.ok) {
    return err(appError('validation_failed', 'proposal does not match the proposal schema'));
  }
  return ok({
    proposal: validated.value,
    producedBy,
    decidedBy: null,
    decidedAt: null,
  });
}

function buildFromDedupe(
  input: BuildProposalFromDedupeInput,
): Result<ReviewableProposal | null, AppError> {
  const { decision, candidate, producedBy } = input;
  if (decision.op === 'NOOP') {
    return ok(null);
  }

  const rationaleCheck = validateRationale(candidate.rationale);
  if (!rationaleCheck.ok) {
    return rationaleCheck;
  }

  const claim = { ...candidate, producedBy };
  const depthCheck = validateMachineDepth(candidate.dokLevel, effectiveOrigin(claim));
  if (!depthCheck.ok) {
    return depthCheck;
  }

  const humanForm = isHumanAuthored(claim) && candidate.ingestMode === 'form';
  const evidenceCheck = validateAuthorshipAndEvidence(candidate.evidenceSpans, humanForm);
  if (!evidenceCheck.ok) {
    return evidenceCheck;
  }

  const evidence = evidenceForSchema(candidate.evidenceSpans, humanForm, producedBy);
  if (decision.op === 'ADD') {
    return finalizeProposal(
      {
        kind: 'ku_create',
        target: candidate.targetKey,
        rationale: candidate.rationale,
        evidence,
        status: 'open',
        op: 'ADD',
      },
      producedBy,
    );
  }
  if (decision.op === 'UPDATE') {
    const target = decision.targetUnitKey;
    if (target === null || target.length === 0) {
      return err(appError('validation_failed', 'update proposal requires a target unit key'));
    }
    return finalizeProposal(
      {
        kind: 'ku_update',
        target,
        rationale: candidate.rationale,
        evidence,
        status: 'open',
        op: 'UPDATE',
      },
      producedBy,
    );
  }
  return assertNever(decision.op);
}

function buildDeprecate(input: DeprecateProposalInput): Result<ReviewableProposal, AppError> {
  const rationaleCheck = validateRationale(input.rationale);
  if (!rationaleCheck.ok) {
    return rationaleCheck;
  }
  const humanForm = isHumanAuthored(input);
  const evidenceCheck = validateAuthorshipAndEvidence(input.evidenceSpans, humanForm);
  if (!evidenceCheck.ok) {
    return evidenceCheck;
  }
  return finalizeProposal(
    {
      kind: 'ku_deprecate',
      target: input.targetUnitKey,
      rationale: input.rationale,
      evidence: evidenceForSchema(input.evidenceSpans, humanForm, input.producedBy),
      status: 'open',
      op: 'DEPRECATE',
    },
    input.producedBy,
  );
}

/** Maps dedupe or deprecate inputs to schema-valid proposals; NOOP yields null. */
export function buildProposal(
  input: BuildProposalInput,
): Result<ReviewableProposal | null, AppError> {
  if ('decision' in input) {
    return buildFromDedupe(input);
  }
  return buildDeprecate(input);
}

/** True only when a human has accepted the proposal. */
export function isApplicable(proposal: ReviewableProposal): boolean {
  return (
    proposal.proposal.status === 'accepted' &&
    proposal.decidedBy !== null &&
    isHumanActor(proposal.decidedBy)
  );
}

export type ProposalV2Evidence = {
  readonly originKey: string;
  readonly authorityClass: AuthorityClass;
};

export type BuildProposalV2Input = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: ProposalKind;
  readonly op: ProposalOpV2;
  readonly target: { readonly unitId: string | null; readonly unitKey: string | null };
  /** Current revision of the target; ignored for `ADD`, required for every other operation. */
  readonly targetRev: number | null;
  readonly payload: unknown;
  readonly groundTruthSha?: GroundTruthSha;
  readonly evidence: readonly ProposalV2Evidence[];
  readonly validation: ProposalValidation;
  readonly riskClass: RiskClass;
  readonly adaptationLocus: AdaptationLocus;
  readonly flags?: readonly string[];
};

const validateProposalV2 = compileValidator(ProposalV2Schema);

/** Authority classes from strongest to weakest; the proposal carries the strongest of its evidence. */
const AUTHORITY_PRECEDENCE: readonly AuthorityClass[] = [
  'code',
  'schema',
  'test',
  'decision-record',
  'pr',
  'document',
  'meeting',
  'ticket',
  'chat',
  'run',
  'synthetic',
];

function authorityRank(value: AuthorityClass): number {
  return AUTHORITY_PRECEDENCE.indexOf(value);
}

function strongestAuthority(evidence: readonly ProposalV2Evidence[]): AuthorityClass {
  let best: AuthorityClass = 'synthetic';
  for (const item of evidence) {
    if (authorityRank(item.authorityClass) < authorityRank(best)) {
      best = item.authorityClass;
    }
  }
  return best;
}

function safePayloadHash(payload: unknown): Result<string, AppError> {
  try {
    return ok(hashPayload(payload));
  } catch {
    return err(appError('validation_failed', 'proposal payload cannot be canonicalised'));
  }
}

/** Builds a schema-valid v2 proposal bound to the target revision and the payload hash. */
export function buildProposalV2(input: BuildProposalV2Input): Result<ProposalV2, AppError> {
  const baseRev = resolveBaseRev(input);
  if (!baseRev.ok) {
    return baseRev;
  }
  const originKeys = [...new Set(input.evidence.map((item) => item.originKey))].sort();
  if (input.kind.startsWith('ku_') && originKeys.length === 0) {
    return err(appError('validation_failed', 'a knowledge proposal needs at least one origin key'));
  }
  const payloadHash = safePayloadHash(input.payload);
  if (!payloadHash.ok) {
    return payloadHash;
  }
  const proposal: ProposalV2 = {
    id: input.id,
    workspaceId: input.workspaceId,
    kind: input.kind,
    op: input.op,
    target: { unitId: input.target.unitId, unitKey: input.target.unitKey },
    baseRev: baseRev.value,
    payload: input.payload,
    payloadHash: payloadHash.value,
    ...(input.groundTruthSha !== undefined ? { groundTruthSha: input.groundTruthSha } : {}),
    originKeys,
    authorityClass: strongestAuthority(input.evidence),
    validation: input.validation,
    riskClass: input.riskClass,
    adaptationLocus: input.adaptationLocus,
    version: 1,
    supersedesProposalId: null,
    flags: [...(input.flags ?? [])],
  };
  const checked = validateProposalV2.validate(proposal);
  if (!checked.ok) {
    return err(appError('validation_failed', 'proposal does not match the v2 proposal schema'));
  }
  return ok(checked.value);
}

function resolveBaseRev(input: BuildProposalV2Input): Result<number, AppError> {
  if (input.op === 'ADD') {
    return ok(0);
  }
  if (input.targetRev === null || !Number.isInteger(input.targetRev) || input.targetRev < 1) {
    return err(
      appError('validation_failed', 'a proposal that changes an existing unit needs its revision'),
    );
  }
  return ok(input.targetRev);
}
