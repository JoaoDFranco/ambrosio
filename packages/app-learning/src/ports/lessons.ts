// SPDX-License-Identifier: Apache-2.0
// Ports of lesson promotion, run corrections and the extra digest sections. No port names a
// person: lessons and answer rates are keyed by work item, run and scope only.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { RunCorrectionProposal, RunStep } from '@ambrosio/domain-learning';
import type { LessonCandidateV2, LessonSignalType, Uuid } from '@ambrosio/schemas';

export type RunQueryStep = RunStep;

export type LessonCandidateInput = {
  readonly trigger: string;
  readonly action: string;
  readonly observedOutcome: string;
  readonly limits: string | null;
  readonly signalType: LessonSignalType;
  readonly workItemId: Uuid;
  /** True when this observation went well for the work item. */
  readonly positive: boolean;
  readonly fromRetry: boolean;
  /** Run records and diffs the observation rests on. */
  readonly episodeIds: readonly Uuid[];
  readonly passedHeldOutEval?: boolean;
};

export interface LessonCandidateRepository {
  /** The candidate with the same trigger and action, in any status; null when none exists. */
  findByIdentity(
    tx: Tx,
    ctx: UseCaseContext,
    identity: { readonly trigger: string; readonly action: string },
  ): Promise<Result<LessonCandidateV2 | null>>;
  save(tx: Tx, ctx: UseCaseContext, candidate: LessonCandidateV2): Promise<Result<void>>;
  /** Candidates in status `open`, ordered by id. */
  listOpen(tx: Tx, ctx: UseCaseContext): Promise<Result<readonly LessonCandidateV2[]>>;
  /** Candidates promoted during the digest period, ordered by id. */
  listPromoted(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly LessonCandidateV2[]>>;
}

export type LessonPromotionProposal = {
  readonly candidateId: string;
  readonly trigger: string;
  readonly action: string;
  readonly observedOutcome: string;
  readonly limits: string | null;
  readonly evidence: {
    readonly episodeIds: readonly string[];
    readonly workItemIds: readonly string[];
  };
};

/** Stages reviewable proposals; accepting any of them stays a human decision. */
export interface LessonProposalSink {
  submitPromotion(
    tx: Tx,
    ctx: UseCaseContext,
    proposal: LessonPromotionProposal,
  ): Promise<Result<{ readonly proposalId: string }>>;
  submitRunCorrection(
    tx: Tx,
    ctx: UseCaseContext,
    proposal: RunCorrectionProposal,
  ): Promise<Result<{ readonly proposalId: string }>>;
}

export type DigestGapQuestion = {
  readonly id: string;
  readonly scope: string;
  readonly text: string;
  /** `colleague` questions are drafts for the owner to approve and are never sent by the digest. */
  readonly audience: 'owner' | 'colleague';
};

export type DigestV2Item = {
  readonly id: string;
  readonly statement: string;
};

export type ScopeAnswerRate = {
  readonly scope: string;
  readonly asked: number;
  readonly answered: number;
};

export interface DigestV2Sources {
  gapQuestions(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly DigestGapQuestion[]>>;
  principleChallenges(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly DigestV2Item[]>>;
  /** Choices between adding a bag reference and locking a principle. */
  principleChoices(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly DigestV2Item[]>>;
  changesetVerdicts(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly DigestV2Item[]>>;
  openContests(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly DigestV2Item[]>>;
  answerRates(
    tx: Tx,
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly ScopeAnswerRate[]>>;
}

export type ColleagueQuestionDraft = {
  readonly id: string;
  readonly scope: string;
  readonly text: string;
  readonly sent: false;
  readonly requiresOwnerApproval: true;
};

export type ScopeAnswerRateReport = ScopeAnswerRate & { readonly rate: number };

export type DigestV2Sections = {
  readonly period: string;
  readonly gapQuestions: readonly DigestGapQuestion[];
  readonly principleChallenges: readonly DigestV2Item[];
  readonly principleChoices: readonly DigestV2Item[];
  readonly promotedLessons: readonly DigestV2Item[];
  readonly changesetVerdicts: readonly DigestV2Item[];
  readonly openContests: readonly DigestV2Item[];
  readonly colleagueQuestionDrafts: readonly ColleagueQuestionDraft[];
  readonly answerRates: readonly ScopeAnswerRateReport[];
};

export type LessonsPorts = {
  readonly candidates: LessonCandidateRepository;
  readonly proposals: LessonProposalSink;
  readonly digest: DigestV2Sources;
};

/** The slice of the lessons service the digest service reads. */
export interface DigestV2SectionsProvider {
  buildDigestSections(ctx: UseCaseContext, period: string): Promise<Result<DigestV2Sections>>;
}
