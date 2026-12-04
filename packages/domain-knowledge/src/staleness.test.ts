// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { effectiveHalfLifeDays } from './activity-half-life';
import { decayWeight, isStale, overdueDays, staleUnitsForReview } from './staleness';
import type { KnowledgeUnit } from './unit';

describe('decayWeight', () => {
  it('halves decayed weight after one half-life', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const weight = decayWeight(1.0, '2026-05-01T00:00:00.000Z', now, 31);
    expect(weight).toBeCloseTo(0.5, 5);
  });

  it('decays continuously within a day instead of in whole-day steps', () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const weight = decayWeight(1.0, '2026-06-01T00:00:00.000Z', now, 1);
    expect(weight).toBeCloseTo(0.5 ** 0.5, 5);
  });

  it('treats a non-positive half-life as invalid and returns zero', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    expect(decayWeight(1.0, '2026-05-01T00:00:00.000Z', now, 0)).toBe(0);
  });

  it('does not decay when half-life is null', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    expect(decayWeight(0.8, '2020-01-01T00:00:00.000Z', now, null)).toBe(0.8);
  });
});

function unit(overrides: Partial<KnowledgeUnit> = {}): KnowledgeUnit {
  return {
    id: 'unit-1',
    workspaceId: 'ws-1',
    key: 'team/example',
    flavour: 'core/concept',
    status: 'accepted',
    currentRevisionId: null,
    dok: null,
    confidence: 'supported',
    humanConfirmed: false,
    classification: 'internal',
    halfLife: 'medium',
    scope: { domains: [], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('activity-scaled staleness', () => {
  const now = new Date('2026-03-01T00:00:00.000Z');

  it('goes stale sooner in a busy area than in a quiet one', () => {
    const busy = effectiveHalfLifeDays(90, 0.25);
    const quiet = effectiveHalfLifeDays(90, 2);
    expect(isStale(unit(), busy, now)).toBe(true);
    expect(isStale(unit(), quiet, now)).toBe(false);
  });

  it('never goes stale without a half-life but still honours validTo', () => {
    expect(isStale(unit(), null, now)).toBe(false);
    expect(isStale(unit({ validTo: '2026-02-01T00:00:00.000Z' }), null, now)).toBe(true);
    expect(overdueDays(unit(), null, now)).toBe(0);
  });

  it('measures overdue days from the end of the effective half-life', () => {
    expect(overdueDays(unit(), 30, now)).toBe(29);
  });

  it('lists only accepted stale units that have an effective half-life, most overdue first', () => {
    const units = [
      unit({ id: 'a', key: 'team/a' }),
      unit({ id: 'b', key: 'team/b', lastVerifiedAt: '2025-06-01T00:00:00.000Z' }),
      unit({ id: 'c', key: 'team/c', status: 'proposed' }),
      unit({ id: 'd', key: 'team/d' }),
    ];
    const halfLives = new Map<string, number | null>([
      ['a', 30],
      ['b', 30],
      ['c', 30],
    ]);
    const proposals = staleUnitsForReview(units, halfLives, now);
    expect(proposals.map((proposal) => proposal.unitKey)).toEqual(['team/b', 'team/a']);
  });
});
