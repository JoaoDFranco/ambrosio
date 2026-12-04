// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  CALIBRATION_V1,
  brierScore,
  brierScoreResult,
  calibrationProposal,
  recheckPriority,
  reliabilityBuckets,
  type Obs,
} from './band-calibration';

function observations(count: number, p: number, positives: number): Obs[] {
  return Array.from({ length: count }, (_, index) => ({ p, y: index < positives ? 1 : 0 }));
}

function propose(obs: readonly Obs[]): ReturnType<typeof calibrationProposal> {
  return calibrationProposal({
    flavour: 'core/concept',
    band: 'supported',
    obs,
    current: CALIBRATION_V1,
  });
}

describe('brierScore', () => {
  it('averages squared error between probability and outcome', () => {
    expect(
      brierScore([
        { p: 1, y: 1 },
        { p: 0, y: 1 },
      ]),
    ).toBeCloseTo(0.5, 10);
    expect(brierScore([{ p: 0.8, y: 1 }])).toBeCloseTo(0.04, 10);
  });

  it('reports an empty observation set as a validation failure', () => {
    const result = brierScoreResult([]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(brierScoreResult([{ p: 0.5, y: 0 }]).ok).toBe(true);
  });
});

describe('reliabilityBuckets', () => {
  it('groups observations into ten equal buckets and keeps the top edge in the last bucket', () => {
    const buckets = reliabilityBuckets([
      { p: 0.05, y: 0 },
      { p: 0.07, y: 1 },
      { p: 1, y: 1 },
    ]);
    expect(buckets).toHaveLength(2);
    expect(buckets[0]).toMatchObject({ lower: 0, upper: 0.1, n: 2, meanY: 0.5 });
    expect(buckets[0]?.meanP).toBeCloseTo(0.06, 10);
    expect(buckets[1]).toMatchObject({ lower: 0.9, upper: 1, n: 1, meanP: 1, meanY: 1 });
  });
});

describe('calibrationProposal', () => {
  it('proposes nothing at 199 observations and proposes at 200', () => {
    expect(propose(observations(199, 0.5, 40))).toEqual({ propose: false });
    expect(propose(observations(200, 0.5, 40))).toEqual({
      propose: true,
      newP: 0.2,
      nextVersion: 2,
    });
  });

  it('proposes only when the gap is above 0.10', () => {
    expect(propose(observations(200, 0.5, 80))).toEqual({ propose: false });
    const above = propose(observations(200, 0.5, 78));
    expect(above).toEqual({ propose: true, newP: 0.39, nextVersion: 2 });
  });
});

describe('recheckPriority', () => {
  it('orders by expected error times impact and breaks ties by unit id', () => {
    const ordered = recheckPriority([
      { unitId: 'b', p: 0.5, impactWeight: 1 },
      { unitId: 'a', p: 0.5, impactWeight: 1 },
      { unitId: 'c', p: 0.95, impactWeight: 1 },
      { unitId: 'd', p: 0.9, impactWeight: 10 },
    ]);
    expect(ordered.map((entry) => entry.unitId)).toEqual(['d', 'a', 'b', 'c']);
  });
});
