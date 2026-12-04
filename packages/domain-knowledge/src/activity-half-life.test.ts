// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  activityFactor,
  countAnchoredCommits,
  effectiveHalfLifeDays,
  empiricalHalfLifeProposal,
  halfLifeTrace,
  type EmpiricalObservation,
} from './activity-half-life';

describe('activityFactor', () => {
  it('clamps the factor to 0.25 when anchored paths are far busier than the repository median', () => {
    expect(
      activityFactor({
        repoMedianCommits28d: 1,
        anchoredPathCommits28d: 100,
        anchoredPathCount: 3,
      }),
    ).toBe(0.25);
  });

  it('clamps the factor to 2.0 when anchored paths are far quieter than the repository median', () => {
    expect(
      activityFactor({
        repoMedianCommits28d: 100,
        anchoredPathCommits28d: 1,
        anchoredPathCount: 3,
      }),
    ).toBe(2);
  });

  it('is 1.0 when nothing is anchored', () => {
    expect(
      activityFactor({ repoMedianCommits28d: 50, anchoredPathCommits28d: 0, anchoredPathCount: 0 }),
    ).toBe(1);
  });

  it('divides by at least one anchored commit', () => {
    expect(
      activityFactor({ repoMedianCommits28d: 1, anchoredPathCommits28d: 0, anchoredPathCount: 2 }),
    ).toBe(1);
  });
});

describe('effectiveHalfLifeDays', () => {
  it('scales finite half-lives and keeps immutable flavours null', () => {
    expect(effectiveHalfLifeDays(90, 2)).toBe(180);
    expect(effectiveHalfLifeDays(null, 2)).toBeNull();
  });

  it('records the factor and anchored commit count for score traces', () => {
    expect(
      halfLifeTrace({ repoMedianCommits28d: 4, anchoredPathCommits28d: 8, anchoredPathCount: 1 }),
    ).toEqual({ activityFactor: 0.5, anchoredCommitCount28d: 8 });
  });
});

describe('countAnchoredCommits', () => {
  it('counts commits in the window that touch an anchored path or a path below it', () => {
    const now = new Date('2026-06-30T00:00:00.000Z');
    const count = countAnchoredCommits(
      [
        { committedAt: new Date('2026-06-29T00:00:00.000Z'), paths: ['src/billing/a.ts'] },
        { committedAt: new Date('2026-06-28T00:00:00.000Z'), paths: ['src/other/b.ts'] },
        { committedAt: new Date('2026-04-01T00:00:00.000Z'), paths: ['src/billing/a.ts'] },
        { committedAt: new Date('2026-06-20T00:00:00.000Z'), paths: ['src/billing-old/a.ts'] },
      ],
      ['src/billing'],
      now,
    );
    expect(count).toBe(1);
  });
});

describe('empiricalHalfLifeProposal', () => {
  function observationsWithGap(count: number, gapDays: number): EmpiricalObservation[] {
    return Array.from({ length: count }, (_, index) => {
      const passedAt = new Date(Date.UTC(2026, 0, 1 + index));
      return { passedAt, firstFailedAt: new Date(passedAt.getTime() + gapDays * 86_400_000) };
    });
  }

  it('proposes nothing at 19 observations and proposes at 20', () => {
    expect(empiricalHalfLifeProposal(observationsWithGap(19, 20), 90)).toEqual({ propose: false });
    const proposal = empiricalHalfLifeProposal(observationsWithGap(20, 20), 90);
    expect(proposal).toMatchObject({ propose: true, proposedDays: 20, observationCount: 20 });
  });

  it('does not propose when the median is within half of the configured value', () => {
    expect(empiricalHalfLifeProposal(observationsWithGap(30, 60), 90)).toEqual({ propose: false });
  });
});
