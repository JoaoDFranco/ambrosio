// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { calendarReviewApplies, evaluateChallenge } from './principle-challenges';

const now = new Date('2026-06-30T00:00:00.000Z');

function verdict(day: number, artifactId: string): { at: Date; artifactId: string } {
  return { at: new Date(Date.UTC(2026, 5, day)), artifactId };
}

const quiet = {
  principleId: 'principle-a',
  dependsOn: [{ status: 'accepted' }],
  contradictingVerdicts: [],
  sweepNonCompliance: false,
  now,
};

describe('evaluateChallenge', () => {
  it('does not challenge a healthy principle', () => {
    expect(evaluateChallenge(quiet)).toEqual({ challenge: false });
  });

  it('challenges when a dependency is stale, disputed, deprecated or superseded', () => {
    for (const status of ['stale', 'disputed', 'deprecated', 'superseded']) {
      const decision = evaluateChallenge({ ...quiet, dependsOn: [{ status }] });
      expect(decision).toMatchObject({ challenge: true, trigger: 'dependency', riskClass: 'D' });
    }
  });

  it('challenges on three distinct contradicting artifacts inside thirty days', () => {
    const three = [verdict(10, 'x'), verdict(12, 'y'), verdict(14, 'z')];
    expect(evaluateChallenge({ ...quiet, contradictingVerdicts: three })).toMatchObject({
      challenge: true,
      trigger: 'contradictions',
    });
    expect(
      evaluateChallenge({
        ...quiet,
        contradictingVerdicts: [...three.slice(0, 2), verdict(15, 'y')],
      }),
    ).toEqual({ challenge: false });
    expect(
      evaluateChallenge({
        ...quiet,
        contradictingVerdicts: [
          verdict(10, 'x'),
          verdict(12, 'y'),
          { at: new Date('2026-04-01'), artifactId: 'z' },
        ],
      }),
    ).toEqual({ challenge: false });
  });

  it('challenges on a sweep finding', () => {
    expect(evaluateChallenge({ ...quiet, sweepNonCompliance: true })).toMatchObject({
      challenge: true,
      trigger: 'sweep',
    });
  });
});

describe('calendarReviewApplies', () => {
  it('applies only to principles without dependencies', () => {
    expect(calendarReviewApplies([])).toBe(true);
    expect(calendarReviewApplies([{ status: 'accepted' }])).toBe(false);
  });
});
