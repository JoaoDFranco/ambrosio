// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  BAG_HALF_LIFE_OUTCOMES,
  learningRate,
  proposeHalfLifeRecalibration,
  signalTarget,
  updateBagWeight,
  type BagWeightState,
} from './bag-weight-v2';

function state(overrides: Partial<BagWeightState> = {}): BagWeightState {
  return {
    referenceId: 'ref-1',
    layer: 'personal',
    weight: 0.5,
    outcomes: 0,
    seenPrIds: [],
    lowStreak: 0,
    lockedT1: false,
    ...overrides,
  };
}

describe('learningRate', () => {
  it('halves the remaining evidence after h outcomes', () => {
    for (const h of [8, 20, 30]) {
      expect((1 - learningRate(h)) ** h).toBeCloseTo(0.5, 12);
    }
  });
});

describe('signalTarget', () => {
  it('maps each source to its evidence target', () => {
    expect(signalTarget('owner_comment')).toBe(1);
    expect(signalTarget('colleague_comment')).toBe(1);
    expect(signalTarget('ci')).toBe(1);
    expect(signalTarget('ai_reviewer')).toBe(0.5);
    expect(signalTarget('agent_self')).toBe(0);
    expect(signalTarget('retrieval')).toBeNull();
    expect(signalTarget('citation')).toBeNull();
  });
});

describe('updateBagWeight', () => {
  it.each([
    ['personal', BAG_HALF_LIFE_OUTCOMES.personal],
    ['team', BAG_HALF_LIFE_OUTCOMES.team],
    ['public', BAG_HALF_LIFE_OUTCOMES.public],
  ] as const)(
    'moves a %s weight by the exact half-life rate toward a positive outcome',
    (layer, h) => {
      const start = state({ layer, weight: 0.3 });
      const result = updateBagWeight(start, {
        source: 'ci',
        prId: 'pr-1',
        blockedByPolicy: false,
      });
      const rate = 1 - 2 ** (-1 / h);
      const computed = 0.3 + rate * (1 - 0.3);
      const expected = layer === 'public' ? Math.min(0.3, computed) : computed;
      expect(result.state.weight).toBeCloseTo(expected, 12);
      expect(result.state.outcomes).toBe(1);
      expect(result.state.seenPrIds).toEqual(['pr-1']);
    },
  );

  it('polarity 0 pulls a ci weight toward zero', () => {
    const result = updateBagWeight(state({ weight: 0.6 }), {
      source: 'ci',
      prId: 'pr-1',
      blockedByPolicy: false,
      polarity: 0,
    });
    expect(result.state.weight).toBeLessThan(0.6);
  });

  it('uses an explicit half-life override', () => {
    const result = updateBagWeight(state({ weight: 0.4 }), {
      source: 'owner_comment',
      prId: 'pr-1',
      blockedByPolicy: false,
      halfLife: 5,
    });
    expect(result.state.weight).toBeCloseTo(0.4 + (1 - 2 ** (-1 / 5)) * 0.6, 12);
  });

  it('ignores retrieval and citation signals', () => {
    for (const source of ['retrieval', 'citation'] as const) {
      const start = state();
      const result = updateBagWeight(start, { source, prId: 'pr-1', blockedByPolicy: false });
      expect(result.state).toBe(start);
      expect(result.maintainerFlag).toBe(false);
    }
  });

  it('ignores a signal the active bundle already enforces', () => {
    const start = state();
    const result = updateBagWeight(start, { source: 'ci', prId: 'pr-1', blockedByPolicy: true });
    expect(result.state).toBe(start);
  });

  it('ignores a pull request that was already counted', () => {
    const first = updateBagWeight(state(), { source: 'ci', prId: 'pr-1', blockedByPolicy: false });
    const second = updateBagWeight(first.state, {
      source: 'owner_comment',
      prId: 'pr-1',
      blockedByPolicy: false,
    });
    expect(second.state).toBe(first.state);
  });

  it('ignores signals for a reference locked by policy', () => {
    const start = state({ lockedT1: true });
    const result = updateBagWeight(start, { source: 'ci', prId: 'pr-1', blockedByPolicy: false });
    expect(result.state).toBe(start);
  });

  it('records agent self-judgement as an outcome without moving the weight', () => {
    const result = updateBagWeight(state({ weight: 0.6 }), {
      source: 'agent_self',
      prId: 'pr-9',
      blockedByPolicy: false,
    });
    expect(result.state.weight).toBe(0.6);
    expect(result.state.outcomes).toBe(1);
    expect(result.state.seenPrIds).toEqual(['pr-9']);
  });

  it('clips weights to the upper and lower bounds', () => {
    let high = state({ weight: 0.94, layer: 'personal' });
    for (let index = 0; index < 200; index += 1) {
      high = updateBagWeight(high, {
        source: 'ci',
        prId: `pr-${String(index)}`,
        blockedByPolicy: false,
        halfLife: 1,
      }).state;
    }
    expect(high.weight).toBe(0.95);
    const floor = updateBagWeight(state({ weight: 0.05 }), {
      source: 'ai_reviewer',
      prId: 'x',
      blockedByPolicy: false,
      halfLife: 40,
    });
    expect(floor.state.weight).toBeGreaterThanOrEqual(0.05);
    const lowered = updateBagWeight(state({ weight: 0.8, layer: 'public' }), {
      source: 'ai_reviewer',
      prId: 'y',
      blockedByPolicy: false,
    });
    expect(lowered.state.weight).toBeGreaterThanOrEqual(0.05);
    expect(lowered.state.weight).toBeLessThan(0.8);
  });

  it('keeps seen pull requests sorted and unique', () => {
    let current = state();
    for (const prId of ['pr-c', 'pr-a', 'pr-b', 'pr-a']) {
      current = updateBagWeight(current, { source: 'ci', prId, blockedByPolicy: false }).state;
    }
    expect(current.seenPrIds).toEqual(['pr-a', 'pr-b', 'pr-c']);
    expect(current.outcomes).toBe(3);
  });

  it('never raises a public weight locally', () => {
    let current = state({ layer: 'public', weight: 0.5 });
    for (let index = 0; index < 20; index += 1) {
      const next = updateBagWeight(current, {
        source: 'owner_comment',
        prId: `pr-${String(index)}`,
        blockedByPolicy: false,
      }).state;
      expect(next.weight).toBeLessThanOrEqual(current.weight);
      current = next;
    }
    expect(current.weight).toBe(0.5);
  });

  it('lowers a public weight on a weak signal without raising it locally', () => {
    const start = state({ layer: 'public', weight: 0.8 });
    const result = updateBagWeight(start, {
      source: 'ai_reviewer',
      prId: 'pr-1',
      blockedByPolicy: false,
    });
    const rate = 1 - 2 ** (-1 / BAG_HALF_LIFE_OUTCOMES.public);
    const computed = 0.8 + rate * (0.5 - 0.8);
    expect(result.state.weight).toBeCloseTo(Math.min(0.8, computed), 12);
    expect(result.state.weight).toBeLessThan(0.8);
  });

  it('ignores a non-finite half-life override', () => {
    const start = state({ weight: 0.4 });
    const result = updateBagWeight(start, {
      source: 'ci',
      prId: 'pr-1',
      blockedByPolicy: false,
      halfLife: Number.NaN,
    });
    expect(result.state).toBe(start);
  });

  it('flags a maintainer after ten consecutive low public outcomes', () => {
    let current = state({ layer: 'public', weight: 0.1 });
    let flagged = false;
    for (let index = 0; index < 10; index += 1) {
      const result = updateBagWeight(current, {
        source: 'agent_self',
        prId: `pr-${String(index)}`,
        blockedByPolicy: false,
      });
      current = result.state;
      flagged = result.maintainerFlag;
      if (index < 9) {
        expect(flagged).toBe(false);
      }
    }
    expect(current.lowStreak).toBe(10);
    expect(flagged).toBe(true);
  });

  it('resets the low streak when the weight is not low', () => {
    const result = updateBagWeight(state({ layer: 'public', weight: 0.5, lowStreak: 4 }), {
      source: 'ci',
      prId: 'pr-1',
      blockedByPolicy: false,
    });
    expect(result.state.lowStreak).toBe(0);
  });
});

describe('proposeHalfLifeRecalibration', () => {
  const alternating = Array.from({ length: 40 }, (_, index) => ({
    predicted: 0.5,
    outcome: (index % 2) as 0 | 1,
  }));
  const allSuccess = Array.from({ length: 40 }, () => ({ predicted: 0.5, outcome: 1 as const }));

  it('needs at least ninety days of data', () => {
    expect(proposeHalfLifeRecalibration(allSuccess, 40, 89)).toEqual({ propose: false });
  });

  it('proposes the half-life with a strictly lower Brier score', () => {
    const result = proposeHalfLifeRecalibration(allSuccess, 40, 90);
    expect(result.propose).toBe(true);
    if (result.propose) {
      expect(result.h).toBe(5);
      expect(result.brier).toBeGreaterThan(0);
    }
  });

  it('does not propose when the current half-life is already best', () => {
    expect(proposeHalfLifeRecalibration(allSuccess, 5, 120)).toEqual({ propose: false });
    expect(proposeHalfLifeRecalibration(alternating, 40, 120)).toEqual({ propose: false });
  });

  it('does not propose from an empty log', () => {
    expect(proposeHalfLifeRecalibration([], 20, 365)).toEqual({ propose: false });
  });
});
