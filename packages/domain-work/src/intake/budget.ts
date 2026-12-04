// SPDX-License-Identifier: Apache-2.0
// Intake time and researcher budgets per depth, with spend tracking and stop rules.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { settingDefault, type IntakeDepth } from '@ambrosio/schemas';

/** Default count of consecutive empty research rounds before stopping when the spec leaves N unspecified. */
export const NO_NEW_FINDINGS_STOP_COUNT = 3;

export type IntakeBudget = {
  readonly depth: IntakeDepth;
  readonly minutes: number;
  readonly researchers: number;
  readonly spentMinutes: number;
};

export type IntakeBudgetOverride = {
  readonly minutes?: number;
  readonly researchers?: number;
};

export type BudgetTracking = {
  readonly remainingMinutes: number;
  readonly isExhausted: boolean;
};

export type ShouldStopResearchInput = {
  readonly checklistAnswered: boolean;
  readonly budget: BudgetTracking;
  readonly recentCallsFoundNew: readonly boolean[];
};

function defaultBudgetForDepth(depth: IntakeDepth): { minutes: number; researchers: number } {
  const defaults = settingDefault('intake.budgets');
  return defaults[depth];
}

function validateResearchers(researchers: number): boolean {
  return Number.isInteger(researchers) && researchers >= 1 && researchers <= 4;
}

function validateOverride(
  depth: IntakeDepth,
  override: IntakeBudgetOverride | undefined,
): Result<{ minutes: number; researchers: number }, AppError> {
  const base = defaultBudgetForDepth(depth);
  const minutes = override?.minutes ?? base.minutes;
  const researchers = override?.researchers ?? base.researchers;
  if (!Number.isInteger(minutes) || minutes <= 0) {
    return err(appError('validation_failed', 'budget minutes must be a positive integer'));
  }
  if (!validateResearchers(researchers)) {
    return err(
      appError(
        'validation_failed',
        'budget researchers must be an integer from 1 through the depth maximum',
      ),
    );
  }
  return ok({ minutes, researchers });
}

export function budgetForDepth(
  depth: IntakeDepth,
  override?: IntakeBudgetOverride,
): Result<IntakeBudget, AppError> {
  const resolved = validateOverride(depth, override);
  if (!resolved.ok) {
    return resolved;
  }
  return ok({
    depth,
    minutes: resolved.value.minutes,
    researchers: resolved.value.researchers,
    spentMinutes: 0,
  });
}

export function trackBudget(budget: IntakeBudget, spentMinutes: number): BudgetTracking {
  const remainingMinutes = Math.max(0, budget.minutes - spentMinutes);
  return {
    remainingMinutes,
    isExhausted: remainingMinutes <= 0,
  };
}

export function shouldStopResearch(input: ShouldStopResearchInput): boolean {
  if (input.checklistAnswered) {
    return true;
  }
  if (input.budget.isExhausted) {
    return true;
  }
  const recent = input.recentCallsFoundNew;
  if (recent.length < NO_NEW_FINDINGS_STOP_COUNT) {
    return false;
  }
  const tail = recent.slice(-NO_NEW_FINDINGS_STOP_COUNT);
  return tail.every((foundNew) => !foundNew);
}

export function rebudget(
  depth: IntakeDepth,
  spentMinutes: number,
  override?: IntakeBudgetOverride,
): Result<IntakeBudget, AppError> {
  const next = budgetForDepth(depth, override);
  if (!next.ok) {
    return next;
  }
  return ok({
    ...next.value,
    spentMinutes: Math.max(0, spentMinutes),
  });
}
