// SPDX-License-Identifier: Apache-2.0
import { settingDefault } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  budgetForDepth,
  NO_NEW_FINDINGS_STOP_COUNT,
  rebudget,
  shouldStopResearch,
  trackBudget,
} from './budget';

describe('budgetForDepth', () => {
  it('returns default budgets of five, fifteen and forty-five minutes with one, two and four researchers', () => {
    const defaults = settingDefault('intake.budgets');
    expect(defaults.baseline).toEqual({ minutes: 5, researchers: 1 });
    expect(defaults.standard).toEqual({ minutes: 15, researchers: 2 });
    expect(defaults.deep).toEqual({ minutes: 45, researchers: 4 });

    const baseline = budgetForDepth('baseline');
    const standard = budgetForDepth('standard');
    const deep = budgetForDepth('deep');
    expect(baseline.ok && baseline.value).toMatchObject({ minutes: 5, researchers: 1 });
    expect(standard.ok && standard.value).toMatchObject({ minutes: 15, researchers: 2 });
    expect(deep.ok && deep.value).toMatchObject({ minutes: 45, researchers: 4 });
  });

  it('rejects non-positive minutes and researchers outside one through four with validation_failed', () => {
    expect(budgetForDepth('standard', { minutes: 0 }).ok).toBe(false);
    expect(budgetForDepth('standard', { researchers: 0 }).ok).toBe(false);
    expect(budgetForDepth('standard', { researchers: 5 }).ok).toBe(false);
  });
});

describe('trackBudget and shouldStopResearch', () => {
  it('stops research when the budget is spent', () => {
    const budget = budgetForDepth('baseline');
    expect(budget.ok).toBe(true);
    if (!budget.ok) {
      return;
    }
    const tracking = trackBudget(budget.value, budget.value.minutes);
    expect(tracking.isExhausted).toBe(true);
    expect(
      shouldStopResearch({ checklistAnswered: false, budget: tracking, recentCallsFoundNew: [] }),
    ).toBe(true);
  });

  it('stops research when the intake checklist is answered', () => {
    const budget = budgetForDepth('standard');
    expect(budget.ok).toBe(true);
    if (!budget.ok) {
      return;
    }
    const tracking = trackBudget(budget.value, 0);
    expect(tracking.isExhausted).toBe(false);
    expect(
      shouldStopResearch({ checklistAnswered: true, budget: tracking, recentCallsFoundNew: [] }),
    ).toBe(true);
  });

  it('stops research after consecutive rounds with no new findings while budget remains', () => {
    const budget = budgetForDepth('standard');
    expect(budget.ok).toBe(true);
    if (!budget.ok) {
      return;
    }
    const tracking = trackBudget(budget.value, 0);
    const recentCallsFoundNew = Array.from({ length: NO_NEW_FINDINGS_STOP_COUNT }, () => false);
    expect(
      shouldStopResearch({ checklistAnswered: false, budget: tracking, recentCallsFoundNew }),
    ).toBe(true);
  });
});

describe('rebudget', () => {
  it('carries spent minutes over when escalation switches depth', () => {
    const baseline = budgetForDepth('baseline');
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) {
      return;
    }
    const spent = 4;
    const afterEscalation = rebudget('deep', spent);
    expect(afterEscalation.ok).toBe(true);
    if (!afterEscalation.ok) {
      return;
    }
    expect(afterEscalation.value).toMatchObject({
      depth: 'deep',
      minutes: 45,
      researchers: 4,
      spentMinutes: spent,
    });
    const tracking = trackBudget(afterEscalation.value, spent);
    expect(tracking.remainingMinutes).toBe(41);
  });
});
