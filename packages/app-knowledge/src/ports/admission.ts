// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for the dual-horizon admission gate and the minimised team outbox.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AdmissionAuditRecord, MinimizerInput } from '@ambrosio/domain-knowledge';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { BrainScopeValue, Classification } from '@ambrosio/schemas';

/** `personal` or a bound team or company brain scope. */
export type AdmissionHorizon = BrainScopeValue;

/** Temperature-zero utility and similarity to what the target brain already holds. */
export interface AdmissionScoringModels {
  utility(
    ctx: UseCaseContext,
    input: { text: string; horizon: AdmissionHorizon },
  ): Promise<Result<number>>;
  similarity(
    ctx: UseCaseContext,
    input: { text: string; horizon: AdmissionHorizon },
  ): Promise<Result<number>>;
}

export type TeamCharter = {
  readonly teamCharter: string;
  readonly transmissionNorm: string;
};

export interface TeamCharterSource {
  charter(ctx: UseCaseContext, brainId: BrainScopeValue): Promise<Result<TeamCharter>>;
}

/** Model-backed rewrite that sees only the claim, an evidence locator and the team charter. */
export interface AirGapTeamMinimizer {
  minimize(ctx: UseCaseContext, input: MinimizerInput): Promise<Result<string>>;
}

/** One node of the evidence and causal ancestry a promoted claim derives from. */
export type GateLineageNode = {
  readonly id: string;
  readonly kind: 'unit' | 'source';
  readonly classification: Classification;
  readonly visibility: 'shared' | 'private';
  readonly storageScope: 'brain' | 'external_sidecar';
  readonly derivedFrom: readonly string[];
};

export type PromotionGateLineage = {
  readonly rootLineageIds: readonly string[];
  readonly nodes: readonly GateLineageNode[];
};

export type PromotionGateRequest = {
  readonly sourceBrainId: BrainScopeValue;
  readonly targetBrainId: BrainScopeValue;
  /** Identifies the candidate being promoted; never a locator or path. */
  readonly unitKey: string;
  readonly lineage?: PromotionGateLineage;
  readonly baseRev: number;
  readonly statement: string;
  readonly body: string;
  readonly tags: readonly string[];
};

export type PromotionGateAnswer =
  | { readonly pass: true; readonly payloadHash: string }
  | { readonly pass: false; readonly reason: string };

/** Runs the lineage, scrub and path checks of the promotion gate without consuming an approval. */
export interface PromotionGatePort {
  check(ctx: UseCaseContext, request: PromotionGateRequest): Promise<Result<PromotionGateAnswer>>;
}

export type AdmissionAuditRow = AdmissionAuditRecord & {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdAt: Iso8601;
};

export interface AdmissionAuditRepository {
  insert(tx: Tx, row: AdmissionAuditRow): Promise<Result<void>>;
}

export type TeamOutboxRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly candidateSha256: string;
  readonly targetBrainId: BrainScopeValue;
  readonly statement: string;
  readonly payloadHash: string;
  readonly status: 'staged';
  readonly stagedAt: Iso8601;
};

export interface TeamOutboxRepository {
  insert(tx: Tx, row: TeamOutboxRow): Promise<Result<void>>;
}

export type PersonalAdmissionSubmission = {
  readonly candidateSha256: string;
  readonly claim: string;
  readonly evidenceLocator: string;
  readonly contentCategory: string;
};

/** Submits an admitted personal candidate to the validated proposal pipeline; it stays a proposal. */
export interface PersonalProposalSubmitter {
  submit(
    tx: Tx,
    ctx: UseCaseContext,
    submission: PersonalAdmissionSubmission,
  ): Promise<Result<{ readonly proposalId: string }>>;
}
