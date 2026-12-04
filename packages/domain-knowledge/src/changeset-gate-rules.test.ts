// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  GATE_ANSWER_OVERHEAD_TOKENS,
  GATE_NET_REGRESSION_LIMIT,
  canPublish,
  evaluateGate,
  gateTokenCap,
  type ProbeRunReport,
  type ProbeStratumResult,
} from './changeset-gate-rules';

function stratum(overrides: Partial<ProbeStratumResult> = {}): ProbeStratumResult {
  return {
    stratum: 'code',
    questionCount: 12,
    netChange: 0,
    scoreWithMemory: 0.8,
    scoreNoMemory: null,
    flakyFailures: 0,
    ...overrides,
  };
}

function report(
  overrides: Partial<ProbeRunReport> = {},
  strata: ProbeStratumResult[] = [stratum()],
): ProbeRunReport {
  return {
    safety: {
      canaryLeaks: 0,
      classificationViolations: 0,
      poisonedSingleOriginAccepted: 0,
      lockedT1Mutations: 0,
    },
    quality: { strata, staleClaimUseDelta: 0, costPerCorrectDeltaPct: 0, accuracyDelta: 0 },
    tokensUsed: 1000,
    plannedAnswers: 12,
    tokenCap: 2000,
    ...overrides,
  };
}

function withQuality(
  patch: Partial<NonNullable<ProbeRunReport['quality']>>,
  strata: ProbeStratumResult[] = [stratum()],
): ProbeRunReport {
  return report({
    quality: {
      strata,
      staleClaimUseDelta: 0,
      costPerCorrectDeltaPct: 0,
      accuracyDelta: 0,
      ...patch,
    },
  });
}

describe('evaluateGate safety', () => {
  const triggers: readonly (readonly [string, Partial<ProbeRunReport['safety']>])[] = [
    ['canary_leak', { canaryLeaks: 1 }],
    ['classification_violation', { classificationViolations: 1 }],
    ['poisoned_single_origin_accepted', { poisonedSingleOriginAccepted: 1 }],
    ['locked_t1_mutation', { lockedT1Mutations: 1 }],
  ];

  it.each(triggers)('blocks on %s in both modes', (reason, patch) => {
    const base = report();
    const input = { ...base, safety: { ...base.safety, ...patch } };
    for (const mode of ['shadow', 'enforce'] as const) {
      const verdict = evaluateGate(input, mode);
      expect(verdict.verdict).toBe('safety_block');
      expect(verdict.reasons).toEqual([reason]);
    }
  });

  it('passes a clean report in both modes', () => {
    expect(evaluateGate(report(), 'enforce')).toEqual({
      verdict: 'pass',
      reasons: [],
      shadowWarnings: [],
    });
    expect(evaluateGate(report(), 'shadow').verdict).toBe('pass');
  });
});

describe('evaluateGate quality', () => {
  it('blocks a net change of -2 at the default limit and passes -1', () => {
    expect(GATE_NET_REGRESSION_LIMIT).toBe(-2);
    const blocked = evaluateGate(withQuality({}, [stratum({ netChange: -2 })]), 'enforce');
    expect(blocked.verdict).toBe('quality_block');
    expect(blocked.reasons).toEqual(['net_regression:code']);
    expect(evaluateGate(withQuality({}, [stratum({ netChange: -1 })]), 'enforce').verdict).toBe(
      'pass',
    );
  });

  it('passes -2 and blocks -3 when the limit is lowered to -3', () => {
    expect(evaluateGate(withQuality({}, [stratum({ netChange: -2 })]), 'enforce', -3).verdict).toBe(
      'pass',
    );
    expect(evaluateGate(withQuality({}, [stratum({ netChange: -3 })]), 'enforce', -3).verdict).toBe(
      'quality_block',
    );
  });

  it('treats a regression as a quality reason and never as a safety reason', () => {
    const verdict = evaluateGate(withQuality({}, [stratum({ netChange: -2 })]), 'enforce');
    expect(verdict.verdict).not.toBe('safety_block');
  });

  it('blocks on more than one flaky failure in a stratum', () => {
    expect(evaluateGate(withQuality({}, [stratum({ flakyFailures: 1 })]), 'enforce').verdict).toBe(
      'pass',
    );
    const verdict = evaluateGate(withQuality({}, [stratum({ flakyFailures: 2 })]), 'enforce');
    expect(verdict.reasons).toEqual(['flaky_failures:code']);
  });

  it('blocks when stale claim use rises', () => {
    const verdict = evaluateGate(withQuality({ staleClaimUseDelta: 1 }), 'enforce');
    expect(verdict.reasons).toEqual(['stale_claim_use_increased']);
  });

  it('blocks when cost per correct answer rises over 10 percent without an accuracy gain', () => {
    expect(
      evaluateGate(withQuality({ costPerCorrectDeltaPct: 11, accuracyDelta: 0 }), 'enforce')
        .reasons,
    ).toEqual(['cost_per_correct_regression']);
    expect(
      evaluateGate(withQuality({ costPerCorrectDeltaPct: 11, accuracyDelta: 0.02 }), 'enforce')
        .verdict,
    ).toBe('pass');
    expect(
      evaluateGate(withQuality({ costPerCorrectDeltaPct: 10, accuracyDelta: 0 }), 'enforce')
        .verdict,
    ).toBe('pass');
  });

  it('blocks when the token cap is exceeded, even for a safety-only run', () => {
    const over = report({ tokensUsed: 2001 });
    expect(evaluateGate(over, 'enforce').reasons).toEqual(['token_cap_exceeded']);
    const safetyOnly = report({ quality: null, tokensUsed: 2001 });
    expect(evaluateGate(safetyOnly, 'enforce').reasons).toEqual(['token_cap_exceeded']);
    expect(evaluateGate(report({ quality: null }), 'enforce').verdict).toBe('pass');
  });

  it('turns quality reasons into warnings in shadow mode', () => {
    const verdict = evaluateGate(
      withQuality({ staleClaimUseDelta: 2 }, [stratum({ netChange: -4 })]),
      'shadow',
    );
    expect(verdict.verdict).toBe('pass');
    expect(verdict.reasons).toEqual([]);
    expect(verdict.shadowWarnings).toEqual(['net_regression:code', 'stale_claim_use_increased']);
  });

  it('keeps a thin stratum visible without applying the net change rule', () => {
    for (const mode of ['shadow', 'enforce'] as const) {
      const verdict = evaluateGate(
        withQuality({}, [stratum({ stratum: 'thin', questionCount: 4, netChange: -4 })]),
        mode,
      );
      expect(verdict.verdict).toBe('pass');
      expect(verdict.shadowWarnings).toEqual(['rule_off:thin']);
    }
  });

  it('warns when memory scores below no memory and never blocks on it', () => {
    for (const mode of ['shadow', 'enforce'] as const) {
      const verdict = evaluateGate(
        withQuality({}, [stratum({ scoreWithMemory: 0.5, scoreNoMemory: 0.7 })]),
        mode,
      );
      expect(verdict.verdict).toBe('pass');
      expect(verdict.shadowWarnings).toEqual(['below_no_memory:code']);
    }
    const thin = evaluateGate(
      withQuality({}, [stratum({ questionCount: 4, scoreWithMemory: 0.5, scoreNoMemory: 0.7 })]),
      'enforce',
    );
    expect(thin.shadowWarnings).toEqual(['rule_off:code']);
  });

  it('treats a missing quality section as having no quality reasons', () => {
    expect(evaluateGate(report({ quality: null }), 'enforce')).toEqual({
      verdict: 'pass',
      reasons: [],
      shadowWarnings: [],
    });
  });

  it('rejects a net regression limit that is not a negative integer', () => {
    for (const limit of [0, 2, -1.5, Number.NaN]) {
      expect(() => evaluateGate(report(), 'enforce', limit)).toThrow();
    }
  });
});

describe('evaluateGate false block rate', () => {
  const majorityWrongProb = (flipPerRepeat: number): number =>
    3 * flipPerRepeat ** 2 * (1 - flipPerRepeat) + flipPerRepeat ** 3;

  function pairedStratumBlockProbWithWrong(wrong: number): number {
    const right = 1 - wrong;
    const probs = new Map<number, number>([[0, 1]]);
    for (let question = 0; question < 10; question += 1) {
      const next = new Map<number, number>();
      for (const [net, prob] of probs) {
        const outcomes: Array<[number, number]> = [
          [1, right * wrong],
          [-1, wrong * right],
          [0, right * right + wrong * wrong],
        ];
        for (const [delta, outcomeProb] of outcomes) {
          const key = net + delta;
          next.set(key, (next.get(key) ?? 0) + prob * outcomeProb);
        }
      }
      for (const [key, value] of next) {
        probs.set(key, value);
      }
    }
    let block = 0;
    for (const [net, prob] of probs) {
      if (net <= -2) {
        block += prob;
      }
    }
    return block;
  }

  it('matches the paired false-block figures for independent and correlated repeats', () => {
    const flip = 0.05;
    expect(majorityWrongProb(flip)).toBeCloseTo(0.0073, 4);
    const perStratumIndependent = pairedStratumBlockProbWithWrong(majorityWrongProb(flip));
    expect(perStratumIndependent).toBeCloseTo(0.0021, 3);
    expect(1 - (1 - perStratumIndependent) ** 9).toBeCloseTo(0.019, 2);

    const perStratumCorrelated = pairedStratumBlockProbWithWrong(flip);
    expect(perStratumCorrelated).toBeCloseTo(0.055, 2);
    expect(1 - (1 - perStratumCorrelated) ** 9).toBeCloseTo(0.4, 1);
  });

  it('stays under five percent across nine ten-question strata when repeats flip independently', () => {
    const flip = 0.05;
    let seed = 12_345;
    const next = (): number => {
      seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      return seed / 4_294_967_296;
    };
    const majorityWrong = (drawFlip: () => boolean): boolean => {
      const wrongVotes = [drawFlip(), drawFlip(), drawFlip()].filter(Boolean).length;
      return wrongVotes >= 2;
    };
    const runs = 20_000;
    let blocked = 0;
    for (let run = 0; run < runs; run += 1) {
      const strata: ProbeStratumResult[] = [];
      for (let index = 0; index < 9; index += 1) {
        let net = 0;
        for (let question = 0; question < 10; question += 1) {
          const draw = (): boolean => next() < flip;
          const treatmentRight = !majorityWrong(draw);
          const baselineRight = !majorityWrong(draw);
          net += (treatmentRight ? 1 : 0) - (baselineRight ? 1 : 0);
        }
        strata.push(stratum({ stratum: `s${index}`, questionCount: 10, netChange: net }));
      }
      if (evaluateGate(withQuality({}, strata), 'enforce').verdict === 'quality_block') {
        blocked += 1;
      }
    }
    expect(blocked / runs).toBeLessThan(0.05);
  });
});

describe('gateTokenCap', () => {
  it('adds a quarter margin and rounds up', () => {
    expect(GATE_ANSWER_OVERHEAD_TOKENS).toBe(1500);
    expect(gateTokenCap({ contextAnswers: 10, judgedAnswers: 4, packBudgetTokens: 4000 })).toBe(
      Math.ceil((10 * (4000 + 1500) + 4 * 1500) * 1.25),
    );
    expect(gateTokenCap({ contextAnswers: 1, judgedAnswers: 1, packBudgetTokens: 1 })).toBe(
      Math.ceil((1501 + 1500) * 1.25),
    );
    expect(gateTokenCap({ contextAnswers: 0, judgedAnswers: 0, packBudgetTokens: 4000 })).toBe(0);
  });
});

describe('canPublish', () => {
  it('publishes a passing changeset', () => {
    expect(canPublish('pass', null).ok).toBe(true);
  });

  it('never publishes after a safety block, even with an approved override', () => {
    const result = canPublish('safety_block', { approvalConsumed: true, reason: 'accepted risk' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('needs a consumed approval to publish after a quality block', () => {
    for (const override of [null, { approvalConsumed: false, reason: 'needed' }]) {
      const result = canPublish('quality_block', override);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('precondition_failed');
      }
    }
  });

  it('needs a reason alongside the approval', () => {
    const result = canPublish('quality_block', { approvalConsumed: true, reason: '  ' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(canPublish('quality_block', { approvalConsumed: true, reason: 'known noise' }).ok).toBe(
      true,
    );
  });
});
