// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  checkBudget,
  emptyBudgetLedger,
  recordSpend,
  withJobLimit,
  type BudgetLimit,
} from './budget';

function ledgerWithLimit(jobType: string, limit: BudgetLimit) {
  const next = withJobLimit(emptyBudgetLedger(), jobType, limit);
  expect(next.ok).toBe(true);
  if (!next.ok) {
    throw new Error('expected valid job limit');
  }
  return next.value;
}

describe('checkBudget nightly minutes', () => {
  it('allows spend exactly at the nightly 30-minute limit and rejects one more minute with details', () => {
    const jobType = 'decision';
    const window = 'nightly-2026-10-30';
    let ledger = ledgerWithLimit(jobType, { minutes: 30 });
    const firstSpend = recordSpend(ledger, jobType, window, { minutes: 29 });
    expect(firstSpend.ok).toBe(true);
    if (!firstSpend.ok) {
      return;
    }
    ledger = firstSpend.value;
    const secondSpend = recordSpend(ledger, jobType, window, { minutes: 1 });
    expect(secondSpend.ok).toBe(true);
    if (!secondSpend.ok) {
      return;
    }
    ledger = secondSpend.value;

    const atLimit = checkBudget(ledger, jobType, window, { minutes: 0 });
    expect(atLimit.ok).toBe(true);

    const over = checkBudget(ledger, jobType, window, { minutes: 1 });
    expect(over.ok).toBe(false);
    if (over.ok) {
      return;
    }
    expect(over.error.code).toBe('budget_exceeded');
    expect(over.error.details).toEqual({
      dimension: 'minutes',
      limit: 30,
      spent: 30,
      requested: 1,
    });
  });
});

describe('recordSpend', () => {
  it('returns a new ledger and rejects negative amounts', () => {
    const ledger = emptyBudgetLedger();
    const next = recordSpend(ledger, 'summary', 'w1', { minutes: 5 });
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.value).not.toBe(ledger);
    expect(ledger.windowSpend).toEqual({});

    const negative = recordSpend(ledger, 'summary', 'w1', { minutes: -1 });
    expect(negative.ok).toBe(false);
    if (negative.ok) {
      return;
    }
    expect(negative.error.code).toBe('validation_failed');
  });
});

describe('unconfigured budget dimensions', () => {
  it('treats a job with no configured budget dimension as unlimited on that dimension', () => {
    const ledger = emptyBudgetLedger();
    const spent = recordSpend(ledger, 'extraction', 'w1', { minutes: 10_000 });
    expect(spent.ok).toBe(true);
    if (!spent.ok) {
      return;
    }
    const check = checkBudget(spent.value, 'extraction', 'w1', { minutes: 1_000_000 });
    expect(check.ok).toBe(true);
  });
});

describe('checkBudget request validation', () => {
  it('rejects non-finite and negative requested amounts', () => {
    const ledger = ledgerWithLimit('summary', { minutes: 10 });
    const nan = checkBudget(ledger, 'summary', 'w1', { minutes: Number.NaN });
    expect(nan.ok).toBe(false);
    if (nan.ok) {
      return;
    }
    expect(nan.error.code).toBe('validation_failed');

    const negative = checkBudget(ledger, 'summary', 'w1', { minutes: -1 });
    expect(negative.ok).toBe(false);
    if (negative.ok) {
      return;
    }
    expect(negative.error.code).toBe('validation_failed');
  });

  it('rejects non-finite and negative configured caps', () => {
    const nanLimit = withJobLimit(emptyBudgetLedger(), 'summary', { minutes: Number.NaN });
    expect(nanLimit.ok).toBe(false);
    if (nanLimit.ok) {
      return;
    }
    expect(nanLimit.error.code).toBe('validation_failed');

    const ledger = ledgerWithLimit('summary', { minutes: 10 });
    const tampered = {
      ...ledger,
      jobLimits: { summary: { minutes: Number.NaN } },
    };
    const check = checkBudget(tampered, 'summary', 'w1', { minutes: 1 });
    expect(check.ok).toBe(false);
    if (check.ok) {
      return;
    }
    expect(check.error.code).toBe('validation_failed');
  });
});

describe('checkBudget tokens and cost', () => {
  it('enforces token and cost caps independently', () => {
    const jobType = 'extraction';
    const window = 'daily';
    let ledger = ledgerWithLimit(jobType, { tokens: 1000, cost: 5 });
    const record = recordSpend(ledger, jobType, window, { tokens: 900, cost: 4 });
    expect(record.ok).toBe(true);
    if (!record.ok) {
      return;
    }
    ledger = record.value;

    expect(checkBudget(ledger, jobType, window, { tokens: 100, cost: 0.5 }).ok).toBe(true);

    const overTokens = checkBudget(ledger, jobType, window, { tokens: 101, cost: 0 });
    expect(overTokens.ok).toBe(false);
    if (overTokens.ok) {
      return;
    }
    expect(overTokens.error.details?.['dimension']).toBe('tokens');

    const overCost = checkBudget(ledger, jobType, window, { tokens: 0, cost: 1.01 });
    expect(overCost.ok).toBe(false);
    if (overCost.ok) {
      return;
    }
    expect(overCost.error.details?.['dimension']).toBe('cost');
  });
});
