// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  checkRecency,
  importance,
  independentRecurrences,
  shouldProposeDeprecation,
  valueScore,
  type ValueScoreInput,
} from './value-score-v2';

const input = (overrides: Partial<ValueScoreInput> = {}): ValueScoreInput => ({
  lockedT1: false,
  owner: 'high',
  independentRecurrences: 0,
  cleanWorkItems180d: 100,
  centralityPercentile: 1,
  elapsedDays: 0,
  effectiveHalfLifeDays: 90,
  highImpact: true,
  ...overrides,
});

describe('value score', () => {
  it('maps owner importance and inferred recurrence', () => {
    expect(importance('high', 0)).toBe(1);
    expect(importance('normal', 0)).toBe(0.6);
    expect(importance('low', 0)).toBe(0.3);
    expect(importance(null, 0)).toBeCloseTo(0.3);
    expect(importance(null, 100)).toBe(1);
  });

  it('halves the recency term every half-life and never decays without one', () => {
    expect(checkRecency(0, 90)).toBe(1);
    expect(checkRecency(90, 90)).toBeCloseTo(0.5);
    expect(checkRecency(9000, null)).toBe(1);
  });

  it('reaches one at the top of every term', () => {
    expect(valueScore(input())).toBeCloseTo(
      0.3 + 0.25 * Math.min(1, Math.log(101) / Math.log(11)) + 0.15 + 0.15 + 0.15,
    );
  });

  it('reaches the floor when every term is at its lowest', () => {
    const score = valueScore(
      input({
        owner: 'low',
        cleanWorkItems180d: 0,
        centralityPercentile: 0,
        elapsedDays: 1e9,
        highImpact: false,
      }),
    );
    expect(score).toBeCloseTo(0.3 * 0.3 + 0.15 * 0.5);
  });

  it('has no score for a locked principle', () => {
    expect(valueScore(input({ lockedT1: true }))).toBeNull();
  });

  it('counts a repeated origin and a repeated work item once and ignores withdrawn events', () => {
    expect(
      independentRecurrences([
        { originKey: 'o1', workItemId: 'w1', withdrawn: false },
        { originKey: 'o1', workItemId: 'w1', withdrawn: false },
        { originKey: 'o2', workItemId: null, withdrawn: false },
        { originKey: 'o3', workItemId: 'w9', withdrawn: true },
      ]),
    ).toBe(3);
  });

  it('proposes deprecation only for a low score with a reason', () => {
    const base = {
      valueScore: 0.1,
      status: 'accepted' as const,
      uncheckedDays: 10,
      effectiveHalfLifeDays: 90,
    };
    expect(shouldProposeDeprecation(base)).toBe(false);
    expect(shouldProposeDeprecation({ ...base, status: 'superseded' })).toBe(true);
    expect(shouldProposeDeprecation({ ...base, status: 'disputed' })).toBe(true);
    expect(shouldProposeDeprecation({ ...base, uncheckedDays: 181 })).toBe(true);
    expect(shouldProposeDeprecation({ ...base, uncheckedDays: 180 })).toBe(false);
    expect(shouldProposeDeprecation({ ...base, status: 'superseded', valueScore: 0.2 })).toBe(
      false,
    );
    expect(shouldProposeDeprecation({ ...base, status: 'superseded', valueScore: null })).toBe(
      false,
    );
  });
});
