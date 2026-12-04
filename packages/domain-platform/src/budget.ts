// SPDX-License-Identifier: Apache-2.0
// Per-job model spend limits for background work; windows are caller-supplied identifiers.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

/** Spend cap on one dimension (minutes map from profile nightlyMinutes). */
export type BudgetLimit = {
  readonly minutes?: number;
  readonly tokens?: number;
  readonly cost?: number;
};

/** Increment applied to a ledger entry. */
export type BudgetSpend = {
  readonly minutes?: number;
  readonly tokens?: number;
  readonly cost?: number;
};

/** Immutable spend totals keyed by job type and window id. */
export type BudgetLedger = {
  readonly jobLimits: Readonly<Partial<Record<string, BudgetLimit>>>;
  readonly windowSpend: Readonly<Partial<Record<string, BudgetSpend>>>;
};

function windowKey(jobType: string, window: string): string {
  return `${jobType}\u0000${window}`;
}

/** Empty ledger; attach limits per job type on the returned object when needed. */
export function emptyBudgetLedger(): BudgetLedger {
  return { jobLimits: {}, windowSpend: {} };
}

/** Returns a new ledger with an immutable limit entry for one job type. */
export function withJobLimit(
  ledger: BudgetLedger,
  jobType: string,
  limit: BudgetLimit,
): Result<BudgetLedger> {
  const validated = validateLimit(limit);
  if (!validated.ok) {
    return err(validated.error);
  }
  return ok({
    jobLimits: { ...ledger.jobLimits, [jobType]: limit },
    windowSpend: ledger.windowSpend,
  });
}

function readNumber(value: number | undefined): number {
  return value ?? 0;
}

function validateSpend(spend: BudgetSpend): Result<BudgetSpend> {
  for (const dimension of ['minutes', 'tokens', 'cost'] as const) {
    const amount = spend[dimension];
    if (amount === undefined) {
      continue;
    }
    if (!Number.isFinite(amount) || amount < 0) {
      return err(appError('validation_failed', `Invalid ${dimension} spend`));
    }
  }
  return ok(spend);
}

function validateLimit(limit: BudgetLimit): Result<void> {
  for (const dimension of ['minutes', 'tokens', 'cost'] as const) {
    const cap = limit[dimension];
    if (cap === undefined) {
      continue;
    }
    if (!Number.isFinite(cap) || cap < 0) {
      return err(appError('validation_failed', `Invalid ${dimension} limit`));
    }
  }
  return ok(undefined);
}

function addSpend(left: BudgetSpend, right: BudgetSpend): BudgetSpend {
  return {
    minutes: readNumber(left.minutes) + readNumber(right.minutes),
    tokens: readNumber(left.tokens) + readNumber(right.tokens),
    cost: readNumber(left.cost) + readNumber(right.cost),
  };
}

/** Returns err(budget_exceeded) when spent plus requested would exceed a configured limit. */
export function checkBudget(
  ledger: BudgetLedger,
  jobType: string,
  window: string,
  request: BudgetSpend,
): Result<void> {
  const validatedRequest = validateSpend(request);
  if (!validatedRequest.ok) {
    return err(validatedRequest.error);
  }
  const limit = ledger.jobLimits[jobType] ?? {};
  const validatedLimit = validateLimit(limit);
  if (!validatedLimit.ok) {
    return err(validatedLimit.error);
  }
  const key = windowKey(jobType, window);
  const spent = ledger.windowSpend[key] ?? {};
  for (const dimension of ['minutes', 'tokens', 'cost'] as const) {
    const cap = limit[dimension];
    // Default chosen: jobs without a configured cap leave that dimension unlimited.
    if (cap === undefined) {
      continue;
    }
    const spentAmount = readNumber(spent[dimension]);
    const requested = readNumber(request[dimension]);
    if (spentAmount + requested > cap) {
      return err(
        appError('budget_exceeded', `Budget exceeded for ${dimension}`, {
          dimension,
          limit: cap,
          spent: spentAmount,
          requested,
        }),
      );
    }
  }
  return ok(undefined);
}

/** Records spend immutably; rejects negative or non-finite amounts. */
export function recordSpend(
  ledger: BudgetLedger,
  jobType: string,
  window: string,
  spend: BudgetSpend,
): Result<BudgetLedger> {
  const validated = validateSpend(spend);
  if (!validated.ok) {
    return validated;
  }
  const key = windowKey(jobType, window);
  const previous = ledger.windowSpend[key] ?? {};
  return ok({
    jobLimits: ledger.jobLimits,
    windowSpend: {
      ...ledger.windowSpend,
      [key]: addSpend(previous, spend),
    },
  });
}
