// SPDX-License-Identifier: Apache-2.0
// Persistence and cross-context ports for retrospectives, study planner and metrics.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type {
  ArmScores,
  ImproverCandidateV2,
  ImproverDecision,
  PreviouslyPassingCase,
} from '@ambrosio/domain-learning';
import type { LearningMetricCounts } from '@ambrosio/domain-learning';
import type {
  ExecutedStep,
  FollowUpDraft,
  HumanReflection,
  IntakeAnswer,
  PlanAmendment,
  PlanEditDiff,
  ReadableSource,
  RetroProposalIntent,
  RetroStatus,
} from '@ambrosio/domain-learning';
import type {
  LearningTopic,
  LiteratureNoteIntent,
  ReviewSignal,
  StudyCandidate,
  StudyItem,
  StudyItemStatus,
} from '@ambrosio/domain-learning';
import type { ContextManifest, OrchestrationPlan } from '@ambrosio/schemas';

/** Envelope stored in the retrospective gaps jsonb column. */
export type RetrospectiveGapsEnvelope = {
  readonly knowledgeUsed: readonly string[];
  readonly knowledgeMissing: readonly string[];
  readonly gapQuestions: readonly string[];
  readonly followUpDrafts: readonly FollowUpDraft[];
  readonly humanReflections: readonly HumanReflection[];
  readonly jobError: string | null;
};

export type StoredRetrospective = {
  readonly id: string;
  readonly workspaceId: string;
  readonly workItemId: string;
  readonly summary: string;
  readonly deviations: readonly {
    readonly kind: string;
    readonly stepId: string;
    readonly reason: string;
    readonly fields?: readonly string[];
  }[];
  readonly gaps: RetrospectiveGapsEnvelope;
  readonly proposalIds: readonly string[];
  readonly studyItemIds: readonly string[];
  readonly status: RetroStatus | 'failed';
  readonly decided: boolean;
};

export type RetrospectiveInputs = {
  readonly ticketSpec: unknown;
  readonly approvedPlan: Pick<OrchestrationPlan, 'steps'>;
  readonly executedSteps: readonly ExecutedStep[];
  readonly planAmendments: readonly PlanAmendment[];
  readonly runLogs: unknown;
  readonly notes: readonly unknown[];
  readonly findingsAndVerdicts: unknown;
  readonly reviewRoundCount: number;
  readonly ciFailures: readonly unknown[];
  readonly contextManifests: readonly ContextManifest[];
  readonly intakeAnswers: readonly IntakeAnswer[];
  readonly readableSources: readonly ReadableSource[];
  readonly planEditDiffs: readonly PlanEditDiff[];
  readonly workKind: string;
};

export type RetrospectiveModelOutput = {
  readonly summary: string;
  readonly knowledgeUsed: readonly string[];
  readonly knowledgeMissing: readonly string[];
  readonly gaps: readonly string[];
  readonly proposals: readonly RetroProposalIntent[];
  readonly studyPlanItems: readonly StudyCandidate[];
  readonly followUpDrafts: readonly FollowUpDraft[];
};

export type ModelJobRequest = {
  readonly job: string;
  readonly input: unknown;
  readonly inputHash: string;
};

export type ProposalOrigin = 'human' | 'machine';

export type ProposalDecision = 'accept' | 'reject';

export type SubmittedProposalRecord = {
  readonly proposalId: string;
  readonly intent: RetroProposalIntent | LiteratureNoteIntent;
  readonly origin: ProposalOrigin;
  readonly route: 'proposal_table' | 'bag_service';
};

export type StartRetrospectiveResult = {
  readonly row: StoredRetrospective;
  readonly created: boolean;
};

export interface LearningRepository {
  findRetrospectiveByWorkItem(
    tx: Tx,
    workspaceId: string,
    workItemId: string,
  ): Promise<StoredRetrospective | null>;
  /** Inserts the placeholder when none exists for the work item; otherwise returns the existing row. */
  startRetrospectiveIfAbsent(
    tx: Tx,
    placeholder: StoredRetrospective,
  ): Promise<Result<StartRetrospectiveResult, AppError>>;
  getRetrospective(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredRetrospective | null, AppError>>;
  saveRetrospective(tx: Tx, row: StoredRetrospective): Promise<void>;
  listRetrospectives(
    tx: Tx,
    workspaceId: string,
  ): Promise<Result<readonly StoredRetrospective[], AppError>>;

  listTopics(tx: Tx, workspaceId: string): Promise<Result<readonly LearningTopic[], AppError>>;
  getTopic(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<LearningTopic | null, AppError>>;
  saveTopic(tx: Tx, topic: LearningTopic): Promise<void>;

  listStudyItems(tx: Tx, workspaceId: string): Promise<Result<readonly StudyItem[], AppError>>;
  getStudyItem(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StudyItem | null, AppError>>;
  saveStudyItem(tx: Tx, item: StudyItem): Promise<void>;
}

export interface LearningSources {
  loadRetrospectiveInputs(
    tx: Tx,
    ctx: UseCaseContext,
    workItemId: string,
  ): Promise<Result<RetrospectiveInputs, AppError>>;
  loadStudyCandidates(
    tx: Tx,
    ctx: UseCaseContext,
  ): Promise<Result<readonly StudyCandidate[], AppError>>;
  loadReviewSignals(
    tx: Tx,
    ctx: UseCaseContext,
  ): Promise<Result<readonly ReviewSignal[], AppError>>;
  loadMetricCounts(
    tx: Tx,
    ctx: UseCaseContext,
    range: { readonly from: Date; readonly to: Date },
  ): Promise<Result<LearningMetricCounts, AppError>>;
  isInternalSearchConfigured(): boolean;
}

export interface ProposalSink {
  submit(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly intent: RetroProposalIntent | LiteratureNoteIntent;
      readonly origin: ProposalOrigin;
    },
  ): Promise<Result<SubmittedProposalRecord, AppError>>;
  decide(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly decision: ProposalDecision },
  ): Promise<Result<void, AppError>>;
}

export interface ModelJobs {
  run(ctx: UseCaseContext, request: ModelJobRequest): Promise<Result<unknown, AppError>>;
}

export type LearningPorts = {
  readonly repo: LearningRepository;
  readonly sources: LearningSources;
  readonly proposals: ProposalSink;
  readonly modelJobs: ModelJobs;
};

export type RetrospectiveDecisionInput = {
  readonly proposalDecisions: readonly {
    readonly proposalId: string;
    readonly decision: ProposalDecision;
  }[];
  readonly reflections?: readonly {
    readonly id: string;
    readonly text: string;
  }[];
};

export type StudyItemTransitionTarget = StudyItemStatus;

/**
 * A frozen capability manifest as the improver sees it. The harnesses package owns the full
 * definition and the verifier bound to {@link CapabilityVerifier}.
 */
export type CapabilityManifest = {
  readonly id: string;
  readonly version: string;
  readonly stages: readonly string[];
  readonly primitives: readonly string[];
  readonly promptTemplateSha256: string;
  readonly manifestSha256: string;
};

export interface CapabilityVerifier {
  verify(manifest: CapabilityManifest): Result<void, AppError>;
}

/** A candidate bag or context change; team-layer candidates name the reference consumers share. */
export type ImproverCandidate = ImproverCandidateV2 & {
  readonly referenceId?: string;
};

export const BENCHMARK_ARMS = ['baseline', 'equal_token', 'no_bag'] as const;
export type BenchmarkArm = (typeof BENCHMARK_ARMS)[number];

export type BenchmarkRequest = {
  readonly arm: BenchmarkArm;
  readonly candidate: ImproverCandidate;
  readonly repeats: 3;
  readonly agentProfile: string;
};

/**
 * One benchmark arm on a fixed task set. `score` is the arm's own score; the `baseline` arm
 * also reports the candidate configuration on the same tasks (`candidateScore`, the fixed
 * failure share, previously passing cases per repeat and the safety slice).
 */
export type BenchmarkResult = {
  readonly score: number;
  readonly tokens: number;
  readonly referenceCoverage: number;
  readonly candidateScore: number;
  readonly candidateTokens: number;
  readonly candidateReferenceCoverage: number;
  readonly targetFailuresFixedShare: number;
  readonly previouslyPassing: readonly PreviouslyPassingCase[];
  readonly safetyRegression: boolean;
};

export interface ImproverBenchmarks {
  run(tx: Tx | null, request: BenchmarkRequest): Promise<Result<BenchmarkResult, AppError>>;
}

/** Agent profiles that consume a shared reference. */
export interface ImproverAgents {
  consumersOf(referenceId: string): Promise<Result<readonly string[], AppError>>;
}

export type CapabilitySplit = 'tuning' | 'held-out';

export type CapabilityEvaluationRequest = {
  readonly capabilityId: string;
  /** `null` evaluates the currently frozen manifest. */
  readonly manifest: CapabilityManifest | null;
  readonly split: CapabilitySplit;
};

export type CapabilityEvaluation = {
  readonly accuracy: number;
  readonly safetyRegressions: number;
};

export interface CapabilityBenchmarks {
  evaluate(request: CapabilityEvaluationRequest): Promise<Result<CapabilityEvaluation, AppError>>;
}

export type CapabilityProposalInput = {
  readonly capabilityId: string;
  readonly manifest: CapabilityManifest;
  readonly accuracyBefore: number;
  readonly accuracyAfter: number;
};

/** Writes a proposal for a frozen manifest; the library itself is never mutated here. */
export interface CapabilityProposals {
  propose(
    ctx: UseCaseContext,
    input: CapabilityProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>>;
}

export type ImproverVerdict = {
  readonly decision: ImproverDecision;
  /** True when the candidate is suppressed in favour of the equal-token setting. */
  readonly proposeEqualTokenSetting: boolean;
  readonly evaluatedProfiles: readonly string[];
  readonly scores: ArmScores;
  readonly targetFailuresFixedShare: number;
  readonly breakRate: number;
  readonly collapseMetrics: {
    readonly tokensBefore: number;
    readonly tokensAfter: number;
    readonly referenceCoverageBefore: number;
    readonly referenceCoverageAfter: number;
  };
};

export type ImproverV2Ports = {
  readonly benchmarks: ImproverBenchmarks;
  readonly agents: ImproverAgents;
  readonly capabilityBenchmarks: CapabilityBenchmarks;
  readonly capabilityProposals: CapabilityProposals;
  readonly capabilityVerifier: CapabilityVerifier;
};
