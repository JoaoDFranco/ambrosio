// SPDX-License-Identifier: Apache-2.0
// Eval case model, grading orchestration, run aggregation and promotion gates.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import {
  gradeDeterministic,
  isGraderKind,
  type GradeResult,
  type GraderSpec,
  type SchemaValidator,
} from './graders';

export type EvalCaseOrigin = 'seeded' | 'verdict' | 'revert';

export type HumanVerdict = 'accepted' | 'false_positive' | 'pre_existing' | 'stacked_pr';

export type EvalCaseDetails =
  | { readonly kind: 'verdict'; readonly verdict: HumanVerdict }
  | { readonly kind: 'revert'; readonly reason: string; readonly linkedRunId: string }
  | {
      readonly kind: 'post_merge_bug';
      readonly linkedRunId: string;
    };

export type EvalCase = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly inputRef: string;
  readonly expected: unknown;
  readonly graders: readonly GraderSpec[];
  readonly origin: EvalCaseOrigin;
  readonly details?: EvalCaseDetails;
};

export type RubricGradeRequest = {
  readonly caseId: string;
  readonly rubricRef: string;
  readonly inputRef: string;
  readonly output: unknown;
};

/** When present, replaces any rubric score for the case (deterministic results still apply). */
export type HumanLabelOverride =
  | { readonly kind: 'pass' }
  | { readonly kind: 'fail' }
  | { readonly kind: 'score'; readonly score: number };

export type GradeCaseResult = {
  readonly passed: boolean;
  readonly score: number;
  readonly deterministicResults: readonly GradeResult[];
  readonly rubricRequests: readonly RubricGradeRequest[];
};

export type EvalCaseFailure = {
  readonly code: AppError['code'];
  readonly message: string;
};

export type EvalCaseResult = {
  readonly caseId: string;
  readonly passed: boolean;
  readonly score: number;
  readonly error?: EvalCaseFailure;
};

export type EvalRunSummary = {
  readonly score: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly total: number;
};

export type EvalRunRecord = {
  readonly summary: EvalRunSummary;
  readonly cases: readonly EvalCaseResult[];
};

/** Default aggregate pass threshold for trial-to-trusted promotion when the product spec is silent. */
export const PROMOTION_PASS_THRESHOLD = 0.85;

/** Default per-rubric pass threshold when the product spec is silent. */
export const RUBRIC_PASS_THRESHOLD = 0.5;

const MAX_EVAL_INPUT_REF_LENGTH = 512;

const INPUT_REF_LINE_BREAK = /[\r\n]/;

export type PromotionEvalResult = {
  readonly passed: boolean;
};

function meanScore(results: readonly GradeResult[]): number {
  if (results.length === 0) {
    return 0;
  }
  const sum = results.reduce((acc, result) => acc + result.score, 0);
  return sum / results.length;
}

function clampUnitInterval(value: number): number {
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

/** Validates that input_ref is a single-line text pointer without embedded content. */
export function validateEvalInputRef(inputRef: string): Result<void, AppError> {
  const trimmed = inputRef.trim();
  if (trimmed.length === 0) {
    return err(appError('validation_failed', 'Eval case input_ref must be a non-empty pointer'));
  }
  if (INPUT_REF_LINE_BREAK.test(inputRef)) {
    return err(
      appError('validation_failed', 'Eval case input_ref must be a single-line text pointer'),
    );
  }
  if (inputRef.length > MAX_EVAL_INPUT_REF_LENGTH) {
    return err(appError('validation_failed', 'Eval case input_ref exceeds maximum length'));
  }
  return ok(undefined);
}

/** Validates grader presence and known kinds on an eval case. */
export function validateEvalCase(evalCase: EvalCase): Result<void, AppError> {
  if (evalCase.graders.length === 0) {
    return err(appError('validation_failed', 'Eval case must declare at least one grader'));
  }
  for (const grader of evalCase.graders) {
    if (!isGraderKind(grader.kind)) {
      return err(
        appError('validation_failed', 'Eval case declares an unknown grader kind', {
          kind: grader.kind,
        }),
      );
    }
  }
  return ok(undefined);
}

export type CaseFromVerdictInput = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly inputRef: string;
  readonly expected: unknown;
  readonly graders: readonly GraderSpec[];
  readonly verdict: HumanVerdict;
};

/** Builds a verdict-origin case from a human review label. */
export function caseFromVerdict(input: CaseFromVerdictInput): EvalCase {
  return Object.freeze({
    id: input.id,
    blueprintKey: input.blueprintKey,
    inputRef: input.inputRef,
    expected: input.expected,
    graders: input.graders,
    origin: 'verdict',
    details: Object.freeze({ kind: 'verdict', verdict: input.verdict }),
  });
}

export type CaseFromRevertInput = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly inputRef: string;
  readonly expected: unknown;
  readonly graders: readonly GraderSpec[];
  readonly reason: string;
  readonly linkedRunId: string;
};

/** Builds a revert-origin regression case. */
export function caseFromRevert(input: CaseFromRevertInput): EvalCase {
  return Object.freeze({
    id: input.id,
    blueprintKey: input.blueprintKey,
    inputRef: input.inputRef,
    expected: input.expected,
    graders: input.graders,
    origin: 'revert',
    details: Object.freeze({
      kind: 'revert',
      reason: input.reason,
      linkedRunId: input.linkedRunId,
    }),
  });
}

export type CaseFromPostMergeBugInput = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly inputRef: string;
  readonly expected: unknown;
  readonly graders: readonly GraderSpec[];
  readonly linkedRunId: string;
};

/** Builds a post-merge bug regression case stored with revert origin and structured details. */
export function caseFromPostMergeBug(input: CaseFromPostMergeBugInput): EvalCase {
  return Object.freeze({
    id: input.id,
    blueprintKey: input.blueprintKey,
    inputRef: input.inputRef,
    expected: input.expected,
    graders: input.graders,
    origin: 'revert',
    details: Object.freeze({
      kind: 'post_merge_bug',
      linkedRunId: input.linkedRunId,
    }),
  });
}

/**
 * Runs deterministic graders first, then collects rubric grade requests without calling a model.
 * Any deterministic failure fails the case even when a human label or rubric would pass.
 * A human label overrides rubric scoring for the combined case score only.
 */
export function gradeCase(
  evalCase: EvalCase,
  output: unknown,
  schemaValidator: SchemaValidator,
  humanLabel?: HumanLabelOverride,
): GradeCaseResult {
  const deterministicResults: GradeResult[] = [];
  const rubricRequests: RubricGradeRequest[] = [];
  const context = {
    expected: evalCase.expected,
    output,
    schemaValidator,
  };

  for (const grader of evalCase.graders) {
    switch (grader.kind) {
      case 'rubric':
        rubricRequests.push(
          Object.freeze({
            caseId: evalCase.id,
            rubricRef: grader.rubricRef,
            inputRef: evalCase.inputRef,
            output,
          }),
        );
        break;
      case 'exact':
      case 'contains':
      case 'json_schema':
      case 'regex':
      case 'ac_coverage':
        deterministicResults.push(gradeDeterministic(grader, context));
        break;
      default:
        assertNever(grader);
    }
  }

  const deterministicPassed = deterministicResults.every((result) => result.passed);
  let score = deterministicResults.length === 0 ? 1 : meanScore(deterministicResults);

  if (humanLabel !== undefined && deterministicPassed) {
    switch (humanLabel.kind) {
      case 'pass':
        score = 1;
        break;
      case 'fail':
        score = 0;
        break;
      case 'score':
        score = clampUnitInterval(humanLabel.score);
        break;
      default:
        assertNever(humanLabel);
    }
  }

  const passed =
    deterministicPassed &&
    (humanLabel === undefined || humanLabel.kind === 'pass' || humanLabel.kind === 'score');

  return Object.freeze({
    passed,
    score: clampUnitInterval(score),
    deterministicResults: Object.freeze(deterministicResults),
    rubricRequests: Object.freeze(rubricRequests),
  });
}

function isUnitIntervalScore(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Records a failed case outcome with the originating error for persistence. */
export function evalCaseFailure(caseId: string, error: AppError): EvalCaseResult {
  return Object.freeze({
    caseId,
    passed: false,
    score: 0,
    error: Object.freeze({ code: error.code, message: error.message }),
  });
}

/**
 * Combines deterministic grading with rubric model scores unless a human label already set the score.
 * Invalid rubric scores fail closed.
 */
export function combineRubricScores(
  graded: GradeCaseResult,
  rubricScores: readonly number[],
  humanLabel?: HumanLabelOverride,
): Result<Pick<EvalCaseResult, 'passed' | 'score'>, AppError> {
  if (humanLabel !== undefined) {
    return ok(Object.freeze({ passed: graded.passed, score: graded.score }));
  }
  let score = graded.score;
  let passed = graded.passed;
  for (const rubricScore of rubricScores) {
    if (!isUnitIntervalScore(rubricScore)) {
      return err(
        appError('validation_failed', 'Rubric score must be a finite number between 0 and 1'),
      );
    }
    score = (score + rubricScore) / 2;
    passed = passed && rubricScore >= RUBRIC_PASS_THRESHOLD;
  }
  return ok(Object.freeze({ passed, score: clampUnitInterval(score) }));
}

/** Aggregates per-case scores into a run summary; order of inputs does not affect the result. */
export function aggregateRun(caseResults: readonly EvalCaseResult[]): EvalRunSummary {
  const sorted = [...caseResults].sort((left, right) => left.caseId.localeCompare(right.caseId));
  const total = sorted.length;
  if (total === 0) {
    return Object.freeze({
      score: 0,
      passedCases: 0,
      failedCases: 0,
      total: 0,
    });
  }
  let passedCases = 0;
  let scoreSum = 0;
  for (const entry of sorted) {
    scoreSum += entry.score;
    if (entry.passed) {
      passedCases += 1;
    }
  }
  return Object.freeze({
    score: scoreSum / total,
    passedCases,
    failedCases: total - passedCases,
    total,
  });
}

/** Blocks publishing when a previously passing case fails or the aggregate score drops. */
export function checkNoRegression(
  previous: EvalRunRecord,
  candidate: EvalRunRecord,
): Result<void, AppError> {
  const previousById = new Map(previous.cases.map((entry) => [entry.caseId, entry] as const));
  const regressed: string[] = [];
  for (const candidateCase of candidate.cases) {
    const prior = previousById.get(candidateCase.caseId);
    if (prior !== undefined && prior.passed && !candidateCase.passed) {
      regressed.push(candidateCase.caseId);
    }
  }
  if (regressed.length > 0) {
    return err(
      appError('precondition_failed', 'Evaluation regression on previously passing cases', {
        regressedCaseIds: regressed,
      }),
    );
  }
  if (candidate.summary.score < previous.summary.score) {
    const scoreRegressed: string[] = [];
    for (const candidateCase of candidate.cases) {
      const prior = previousById.get(candidateCase.caseId);
      if (prior !== undefined && candidateCase.score < prior.score) {
        scoreRegressed.push(candidateCase.caseId);
      }
    }
    return err(
      appError('precondition_failed', 'Evaluation aggregate score regressed', {
        previousScore: previous.summary.score,
        candidateScore: candidate.summary.score,
        regressedCaseIds: scoreRegressed,
      }),
    );
  }
  return ok(undefined);
}

function runMeetsPromotionThreshold(run: EvalRunRecord): boolean {
  return run.summary.total > 0 && run.summary.score >= PROMOTION_PASS_THRESHOLD;
}

function revertOriginFailed(run: EvalRunRecord, evalCases: readonly EvalCase[]): boolean {
  const origins = new Map(evalCases.map((entry) => [entry.id, entry.origin] as const));
  for (const result of run.cases) {
    if (origins.get(result.caseId) === 'revert' && !result.passed) {
      return true;
    }
  }
  return false;
}

/**
 * Promotion requires passing empty-bag and starter-bag runs, no failing revert-origin cases,
 * and at least one eval case in the catalogue.
 */
export function evaluatePromotion(
  emptyBagRun: EvalRunRecord,
  starterBagRun: EvalRunRecord,
  evalCases: readonly EvalCase[],
): PromotionEvalResult {
  if (evalCases.length === 0) {
    return Object.freeze({ passed: false });
  }
  if (!runMeetsPromotionThreshold(emptyBagRun) || !runMeetsPromotionThreshold(starterBagRun)) {
    return Object.freeze({ passed: false });
  }
  if (revertOriginFailed(emptyBagRun, evalCases) || revertOriginFailed(starterBagRun, evalCases)) {
    return Object.freeze({ passed: false });
  }
  return Object.freeze({ passed: true });
}

/** Exhaustiveness helper for eval case origin switches in sibling modules. */
export function assertEvalCaseOrigin(origin: EvalCaseOrigin): void {
  switch (origin) {
    case 'seeded':
    case 'verdict':
    case 'revert':
      return;
    default:
      assertNever(origin);
  }
}
