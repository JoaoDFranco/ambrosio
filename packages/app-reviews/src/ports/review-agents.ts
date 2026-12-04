// SPDX-License-Identifier: Apache-2.0
// Own-PR review agent and persistence ports for the review pipeline.

import type { ApprovalGate, Tx } from '@ambrosio/app-kit';
import type { CommentClass, ProposalTarget } from '@ambrosio/domain-reviews';
import type { AppError, Result } from '@ambrosio/kernel';
import type { ExplainerDocument, HumanVerdict, ReviewFinding } from '@ambrosio/schemas';
import type { PrSnapshot } from '@ambrosio/schemas';

import type { GitHubPort } from './github';

export type { GitHubPort };

export type ReviewVerdictKind = HumanVerdict;

export type StoredReview = {
  readonly id: string;
  readonly prId: string;
  readonly round: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly riskTier: string;
  /** Preflight reviews exist for design feedback only and are never posted. */
  readonly mode?: 'standard' | 'preflight';
  readonly status: 'running' | 'complete' | 'partial' | 'failed';
  readonly roundCap: number;
  readonly walkthrough: ExplainerDocument | null;
  readonly githubPostState: 'local' | 'posted' | 'unknown' | null;
  readonly createdAt: Date;
};

export type StoredFinding = {
  readonly id: string;
  readonly reviewId: string;
  readonly finding: ReviewFinding;
  readonly humanVerdict: HumanVerdict | null;
  readonly verdictReason: string | null;
  readonly posted: boolean;
};

export type StoredReviewInstruction = {
  readonly id: string;
  readonly reviewId: string;
  readonly body: string;
  readonly classification: CommentClass;
  readonly fixerStepId: string | null;
  readonly createdAt: Date;
};

export type LensDimension = ReviewFinding['dimension'];

/** Lens input omits writer-only planning artifacts so the reviewer stays independent. */
export type LensRequest = {
  readonly dimension: LensDimension;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly policyBundleHash: string;
  readonly brainWatermark: string;
  readonly diff: string;
  readonly ticketSpec: string;
  /** Approved plan artifact references from the run manifest only; no writer rationale. */
  readonly planArtifactRefs: readonly string[];
  readonly prBody: string;
  readonly ciState: PrSnapshot['pr']['ci'];
  readonly contextManifest: readonly string[];
  readonly readOnly: true;
};

export type { ProposalTarget };

export type VerifierLensOutput = {
  readonly votes: number;
  readonly agree: number;
  readonly checkedBy: readonly string[];
};

export type DesignReviewContext = {
  readonly headSha: string;
  readonly policyVersion: string;
  readonly changedPaths: readonly string[];
  readonly riskTier: string;
};

export type WriterStepBundle = {
  readonly policyBundleHash: string;
  readonly brainWatermark: string;
};

export type RunManifestRef = {
  readonly kind: string;
  readonly ref: string;
};

export type ReviewBundle = {
  readonly prId: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly title: string;
  readonly prBody: string;
  readonly policyVersion: string;
  readonly diffText: string;
  readonly changedPaths: readonly string[];
  readonly diffLineCount: number;
  readonly ciState: PrSnapshot['pr']['ci'];
  readonly ticketSpec: string;
  readonly planSummary: string;
  readonly runManifest: readonly RunManifestRef[];
  readonly acceptanceCriteria: readonly { readonly id: string; readonly text: string }[];
  readonly writerSelfAssessment: readonly {
    readonly ruleId: string;
    readonly verdict: 'pass' | 'fail' | 'unknown';
  }[];
  readonly reviewerRuleVerdicts: readonly {
    readonly ruleId: string;
    readonly verdict: 'pass' | 'fail' | 'unknown';
  }[];
};

export type BagSignalKind = 'verdict' | 'instruction' | 'note';

export type BagSignalInput =
  | {
      readonly kind: 'verdict';
      readonly reviewId: string;
      readonly findingId: string;
      readonly verdict: ReviewVerdictKind;
    }
  | {
      readonly kind: 'instruction';
      readonly reviewId: string;
      readonly instructionId: string;
      readonly classification: CommentClass;
    }
  | {
      readonly kind: 'note';
      readonly reviewId: string;
      readonly body: string;
    };

export interface ReviewAgents {
  runLens(request: LensRequest): Promise<Result<readonly ReviewFinding[], AppError>>;

  verify(
    finding: ReviewFinding,
    bundle: ReviewBundle,
  ): Promise<Result<VerifierLensOutput, AppError>>;

  explain(
    bundle: ReviewBundle,
    findings: readonly ReviewFinding[],
  ): Promise<Result<ExplainerDocument, AppError>>;

  classifyComment(body: string): Promise<Result<CommentClass, AppError>>;

  designReview(
    context: DesignReviewContext,
  ): Promise<Result<{ readonly summary: string }, AppError>>;
}

export interface ReviewRepository {
  insertReview(tx: Tx, review: Omit<StoredReview, 'id' | 'createdAt'>): Promise<StoredReview>;

  updateReview(
    tx: Tx,
    reviewId: string,
    patch: Partial<
      Pick<StoredReview, 'status' | 'walkthrough' | 'githubPostState' | 'headSha' | 'round'>
    >,
  ): Promise<void>;

  findReview(tx: Tx, reviewId: string): Promise<StoredReview | null>;

  listRounds(tx: Tx, prId: string): Promise<readonly StoredReview[]>;

  insertFinding(tx: Tx, finding: Omit<StoredFinding, 'id'>): Promise<StoredFinding>;

  updateFinding(
    tx: Tx,
    findingId: string,
    patch: Partial<Pick<StoredFinding, 'finding' | 'humanVerdict' | 'verdictReason' | 'posted'>>,
  ): Promise<void>;

  findFinding(tx: Tx, findingId: string): Promise<StoredFinding | null>;

  listFindings(tx: Tx, reviewId: string): Promise<readonly StoredFinding[]>;

  insertInstruction(
    tx: Tx,
    instruction: Omit<StoredReviewInstruction, 'id' | 'createdAt'>,
  ): Promise<StoredReviewInstruction>;

  listInstructions(tx: Tx, reviewId: string): Promise<readonly StoredReviewInstruction[]>;

  updateInstruction(
    tx: Tx,
    instructionId: string,
    patch: Partial<Pick<StoredReviewInstruction, 'fixerStepId'>>,
  ): Promise<void>;
}

export interface ReviewBundleSource {
  loadWriterStep(tx: Tx, prId: string): Promise<WriterStepBundle>;

  loadBundle(tx: Tx, prId: string): Promise<ReviewBundle>;

  loadRangeDiff(tx: Tx, prId: string, fromSha: string, toSha: string): Promise<string>;
}

export interface FixerLauncher {
  startFixerStep(
    tx: Tx,
    input: {
      readonly reviewId: string;
      readonly instructionId: string;
      readonly body: string;
      readonly round: number;
    },
  ): Promise<Result<{ readonly stepId: string }, AppError>>;
}

export interface BagSignals {
  record(signal: BagSignalInput): Promise<void>;
}

export type ReviewPorts = {
  readonly agents: ReviewAgents;
  readonly reviews: ReviewRepository;
  readonly bundles: ReviewBundleSource;
  readonly fixer: FixerLauncher;
  readonly signals: BagSignals;
  readonly github: GitHubPort;
  readonly approvals: ApprovalGate;
};
