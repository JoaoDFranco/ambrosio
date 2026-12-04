// SPDX-License-Identifier: Apache-2.0
// Persistence and cross-context ports for the improver and Dream Cycle.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type {
  ImproverContext,
  ImproverEvalResult,
  ImproverSignal,
} from '@ambrosio/domain-learning';
import type {
  DreamBudget,
  DreamQuestionItem,
  DreamRunState,
} from '@ambrosio/domain-learning';
import type { DreamPhase, DreamRunReport, Proposal } from '@ambrosio/schemas';

import type { ImproverV2Ports, ModelJobs, ProposalSink } from './learning';

export type { ProposalSink } from './learning';

/** Read-only pointer to prepared overnight artifacts for active sprint work items. */
export type ArtifactRef = {
  readonly kind: 'context_pack' | 'research_brief';
  readonly ref: string;
  readonly workItemId: string;
};

/** Snapshot of how overnight shadow proposals overlap hand-curated work. */
export type DreamShadowComparison = {
  readonly generatedCount: number;
  readonly handCuratedCount: number;
  readonly matchedProposalIds: readonly string[];
  readonly generatedOnlyProposalIds: readonly string[];
  readonly handCuratedOnlyProposalIds: readonly string[];
};

export type DreamRunStatus = 'running' | 'completed' | 'budget_stopped' | 'failed';

/**
 * Report content the overnight report schema has no field for. It is persisted beside the
 * validated report and never mixed into the proposal list or its review cap.
 */
export type DreamReportExtras = {
  readonly artifacts: readonly ArtifactRef[];
  readonly shadowComparison: DreamShadowComparison | null;
  /** Human decisions on normative or high-depth units, kept apart from the capped proposals. */
  readonly questions: readonly DreamQuestionItem[];
};

export type StoredDreamRun = {
  readonly id: string;
  readonly workspaceId: string;
  readonly trigger: 'nightly' | 'manual';
  readonly status: DreamRunStatus;
  readonly watermark: number;
  readonly phase: DreamPhase;
  readonly budget: DreamBudget;
  readonly spent: DreamBudget;
  readonly checkpoint: DreamRunCheckpoint | null;
  readonly reportId: string | null;
  readonly report: DreamRunReport | null;
  readonly reportExtras: DreamReportExtras | null;
  readonly state: DreamRunState;
  readonly startedAt: string;
  readonly completedAt: string | null;
};

export type DreamRunCheckpoint = {
  readonly phase: DreamPhase;
  readonly spent: DreamBudget;
  readonly body: unknown;
  readonly proposalIds: readonly string[];
  readonly questionIds: readonly string[];
  readonly anticipatoryArtifacts?: readonly ArtifactRef[];
};

export type DreamRunInput = {
  readonly trigger: 'nightly' | 'manual';
  readonly budget?: { readonly usd: number; readonly minutes: number };
};

/**
 * Consumer-owned port of the overnight consolidation engine. The server wires an adapter that
 * runs the staged, checkpointed Dream cycle and maps its run rows to {@link StoredDreamRun}.
 */
export interface DreamRunner {
  run(ctx: UseCaseContext, input: DreamRunInput): Promise<Result<StoredDreamRun, AppError>>;
  resume(ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun, AppError>>;
  list(ctx: UseCaseContext): Promise<Result<readonly StoredDreamRun[], AppError>>;
  get(ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun | null, AppError>>;
}

export type DreamPorts = {
  readonly runner: DreamRunner;
};

export type ImproverEvalRequest = {
  readonly blueprintTarget: string;
  readonly currentVersion: string;
  readonly candidateVersion: string;
};

export type ImproverEvalOutcome = ImproverEvalResult & {
  readonly failingCases: readonly string[];
};

/**
 * Run-level improver settings. Candidate text, diffs, bag keys and the method-fault decision are
 * derived per signal cluster and never shared across clusters.
 */
export type ImproverRuntimeDefaults = Pick<ImproverContext, 'lockedPolicyKeys' | 'currentVersions'>;

export type ImproverBagSubmitInput = {
  readonly agentKey: string;
  readonly statement: string;
  readonly evidenceRefs: readonly string[];
};

export type ImproverVersionSubmitInput = {
  readonly proposal: Proposal;
  readonly changelog: string;
  readonly publishable: boolean;
  readonly failingCases: readonly string[];
};

export interface ImproverSources {
  loadSignals(
    tx: Tx,
    ctx: UseCaseContext,
    sinceWatermark: number,
  ): Promise<Result<readonly ImproverSignal[], AppError>>;
  countNewSignalsSinceLastRun(tx: Tx, workspaceId: string): Promise<Result<number, AppError>>;
  loadContext(tx: Tx, ctx: UseCaseContext): Promise<Result<ImproverRuntimeDefaults, AppError>>;
  lastCompletedWatermark(tx: Tx, workspaceId: string): Promise<Result<number, AppError>>;
}

export interface EvalRunner {
  runBlueprintEval(
    ctx: UseCaseContext,
    input: ImproverEvalRequest,
  ): Promise<Result<ImproverEvalOutcome, AppError>>;
}

export type ImproverProposalSink = ProposalSink & {
  submitBagDelta(
    tx: Tx,
    ctx: UseCaseContext,
    input: ImproverBagSubmitInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>>;
  submitVersionProposal(
    tx: Tx,
    ctx: UseCaseContext,
    input: ImproverVersionSubmitInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>>;
};

export type ImproverPorts = {
  readonly sources: ImproverSources;
  readonly evalRunner: EvalRunner;
  readonly proposals: ImproverProposalSink;
  readonly modelJobs: ModelJobs;
  readonly improverV2: ImproverV2Ports;
};
