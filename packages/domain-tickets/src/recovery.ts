// SPDX-License-Identifier: Apache-2.0
// Crash recovery search for in-flight create steps; never auto-creates a duplicate issue.

import {
  appError,
  assertNever,
  err,
  normaliseWhitespace,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';

/** Recovery window for matching possibly-created issues after a crash. */
export const RECOVERY_WINDOW_MINUTES = 60;

export type RecoveryStepContext = {
  readonly provider: string;
  readonly projectKey: string;
  readonly reporterAccountId: string;
  readonly summary: string;
};

export type SearchedIssue = {
  readonly provider: string;
  readonly issueKey: string;
  readonly projectKey: string;
  readonly reporterAccountId: string;
  readonly summary: string;
  readonly createdAt: Date;
};

export type RecoveryCandidate = SearchedIssue;

export type RecoveryConfirmationAction = 'confirm_match' | 'confirm_absent_then_retry';

export type RecoveryAssessment = {
  readonly kind: 'unknown_outcome';
  readonly stepId: string;
  readonly candidates: readonly RecoveryCandidate[];
  readonly allowedConfirmations: readonly RecoveryConfirmationAction[];
};

/** The human's answer to an unknown-outcome assessment. */
export type RecoveryDecision =
  | { readonly kind: 'confirm_match'; readonly issueKey: string }
  | { readonly kind: 'confirm_absent_then_retry' };

declare const validatedDecision: unique symbol;

/** A decision that passed `validateRecoveryDecision`; the only way out of an unknown step. */
export type ValidatedRecoveryDecision = RecoveryDecision & {
  readonly [validatedDecision]: true;
};

function withinRecoveryWindow(createdAt: Date, now: Date): boolean {
  const windowMs = RECOVERY_WINDOW_MINUTES * 60 * 1000;
  const earliest = new Date(now.getTime() - windowMs);
  return createdAt.getTime() >= earliest.getTime() && createdAt.getTime() <= now.getTime();
}

function summariesMatch(left: string, right: string): boolean {
  return normaliseWhitespace(left) === normaliseWhitespace(right);
}

/** Finds issues that might be the outcome of an in-flight create step. */
export function findRecoveryCandidates(
  stepContext: RecoveryStepContext,
  searchedIssues: readonly SearchedIssue[],
  now: Date,
): readonly RecoveryCandidate[] {
  return searchedIssues.filter(
    (issue) =>
      issue.provider === stepContext.provider &&
      issue.projectKey === stepContext.projectKey &&
      issue.reporterAccountId === stepContext.reporterAccountId &&
      summariesMatch(issue.summary, stepContext.summary) &&
      withinRecoveryWindow(issue.createdAt, now),
  );
}

/**
 * Assesses a sent create step whose outcome was not observed. The outcome is always unknown and needs a
 * human confirmation; the absent-then-retry option is offered even when candidates exist.
 */
export function assessRecovery(
  step: { readonly stepId: string; readonly step: string; readonly state: string },
  stepContext: RecoveryStepContext,
  searchedIssues: readonly SearchedIssue[],
  now: Date,
): Result<RecoveryAssessment, AppError> {
  if (step.step !== 'create' || (step.state !== 'in_flight' && step.state !== 'unknown')) {
    return err(
      appError('invariant_violated', 'recovery applies only to an unobserved create step', {
        stepId: step.stepId,
        step: step.step,
        state: step.state,
      }),
    );
  }

  const candidates = findRecoveryCandidates(stepContext, searchedIssues, now);
  const allowedConfirmations: readonly RecoveryConfirmationAction[] =
    candidates.length > 0
      ? ['confirm_match', 'confirm_absent_then_retry']
      : ['confirm_absent_then_retry'];

  return ok({ kind: 'unknown_outcome', stepId: step.stepId, candidates, allowedConfirmations });
}

/** Checks a human decision against the assessment; a matched key must be one of the candidates. */
export function validateRecoveryDecision(
  assessment: RecoveryAssessment,
  decision: RecoveryDecision,
): Result<ValidatedRecoveryDecision, AppError> {
  if (!assessment.allowedConfirmations.includes(decision.kind)) {
    return err(
      appError('validation_failed', 'recovery decision is not offered for this assessment', {
        stepId: assessment.stepId,
        decision: decision.kind,
      }),
    );
  }

  switch (decision.kind) {
    case 'confirm_match': {
      const known = assessment.candidates.some(
        (candidate) => candidate.issueKey === decision.issueKey,
      );
      if (!known) {
        return err(
          appError('validation_failed', 'confirmed issue key is not among recovery candidates', {
            stepId: assessment.stepId,
            issueKey: decision.issueKey,
          }),
        );
      }
      return ok(decision as ValidatedRecoveryDecision);
    }
    case 'confirm_absent_then_retry':
      return ok(decision as ValidatedRecoveryDecision);
    default:
      assertNever(decision);
  }
}
