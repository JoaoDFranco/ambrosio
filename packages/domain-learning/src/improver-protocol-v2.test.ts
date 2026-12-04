// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  assertAdaptationLocus,
  breakRate,
  decideImprover,
  freezeHarnessLibrary,
  type ImproverCandidateV2,
  type ImproverDecisionInput,
} from './improver-protocol-v2';
import { planImprovement, type SignalCluster } from './improver';

const candidate: ImproverCandidateV2 = {
  id: 'cand-1',
  adaptationLocus: 'external-state',
  layer: 'personal',
  consumingAgentProfiles: ['implementer'],
};

function decision(overrides: Partial<ImproverDecisionInput> = {}): ImproverDecisionInput {
  return {
    candidate,
    scores: { baseline: 0.5, equalToken: 0.6, noBag: 0.55, candidate: 0.8 },
    report: {
      targetFailuresFixedShare: 0.5,
      breakRate: 0.01,
      collapseMetrics: {
        tokensBefore: 100,
        tokensAfter: 90,
        referenceCoverageBefore: 0.9,
        referenceCoverageAfter: 0.9,
      },
    },
    maxBreakRate: 0.05,
    safetyRegression: false,
    evaluatedProfiles: ['implementer'],
    ...overrides,
  };
}

describe('assertAdaptationLocus', () => {
  it('rejects a parametric candidate', () => {
    const result = assertAdaptationLocus({ ...candidate, adaptationLocus: 'parametric' });
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });

  it('rejects a candidate that declares no adaptation locus', () => {
    const undeclared = { ...candidate } as Record<string, unknown>;
    delete undeclared['adaptationLocus'];
    const result = assertAdaptationLocus(undeclared as typeof candidate);
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });

  it('accepts external-state and in-context candidates', () => {
    expect(assertAdaptationLocus(candidate).ok).toBe(true);
    expect(assertAdaptationLocus({ ...candidate, adaptationLocus: 'in-context' }).ok).toBe(true);
  });
});

describe('decideImprover', () => {
  it('proposes a candidate that beats every arm', () => {
    expect(decideImprover(decision())).toEqual({ kind: 'propose' });
  });

  it('blocks a parametric candidate', () => {
    const result = decideImprover(
      decision({ candidate: { ...candidate, adaptationLocus: 'parametric' } }),
    );
    expect(result.kind).toBe('block');
  });

  it('blocks a candidate that scores below the no-bag arm', () => {
    const result = decideImprover(
      decision({ scores: { baseline: 0.5, equalToken: 0.4, noBag: 0.7, candidate: 0.6 } }),
    );
    expect(result).toEqual({ kind: 'block', reason: 'candidate scores below the no-bag arm' });
  });

  it('suppresses a candidate that only ties the equal-token arm', () => {
    const result = decideImprover(
      decision({ scores: { baseline: 0.5, equalToken: 0.7, noBag: 0.55, candidate: 0.7 } }),
    );
    expect(result).toEqual({ kind: 'suppress_prefer_equal_token' });
  });

  it('blocks on a safety regression', () => {
    expect(decideImprover(decision({ safetyRegression: true })).kind).toBe('block');
  });

  it('blocks when the break rate is over the limit but not at it', () => {
    const over = decision({ report: { ...decision().report, breakRate: 0.06 } });
    expect(decideImprover(over).kind).toBe('block');
    const at = decision({ report: { ...decision().report, breakRate: 0.05 } });
    expect(decideImprover(at)).toEqual({ kind: 'propose' });
  });

  it('blocks a team reference not evaluated for every consuming profile', () => {
    const result = decideImprover(
      decision({
        candidate: { ...candidate, layer: 'team', consumingAgentProfiles: ['a', 'b'] },
        evaluatedProfiles: ['a'],
      }),
    );
    expect(result).toEqual({
      kind: 'block',
      reason: 'team reference not evaluated for every consuming agent',
    });
  });

  it('proposes a team reference evaluated for every consuming profile', () => {
    const result = decideImprover(
      decision({
        candidate: { ...candidate, layer: 'team', consumingAgentProfiles: ['a', 'b'] },
        evaluatedProfiles: ['b', 'a'],
      }),
    );
    expect(result).toEqual({ kind: 'propose' });
  });
});

describe('breakRate', () => {
  it('counts cases failing in at least two of three repeats', () => {
    expect(
      breakRate([
        { repeats: [true, true, true] },
        { repeats: [false, true, true] },
        { repeats: [false, false, true] },
        { repeats: [false, false, false] },
      ]),
    ).toBe(0.5);
  });

  it('is zero without previously passing cases', () => {
    expect(breakRate([])).toBe(0);
  });
});

describe('freezeHarnessLibrary', () => {
  const base = {
    split: 'held-out',
    accuracyBefore: 0.6,
    accuracyAfter: 0.7,
    safetyRegressions: 0,
    sha256: 'a'.repeat(64),
  } as const;

  it('freezes an improved held-out library', () => {
    const result = freezeHarnessLibrary(base);
    expect(result.ok && result.value.version).toBe('a'.repeat(12));
  });

  it('refuses the tuning split', () => {
    const result = freezeHarnessLibrary({ ...base, split: 'tuning' });
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('refuses without an accuracy improvement', () => {
    expect(freezeHarnessLibrary({ ...base, accuracyAfter: 0.6 }).ok).toBe(false);
  });

  it('refuses with a safety regression', () => {
    const result = freezeHarnessLibrary({ ...base, safetyRegressions: 1 });
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });

  it('refuses a malformed digest', () => {
    const result = freezeHarnessLibrary({ ...base, sha256: 'xyz' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('planImprovement adaptation locus', () => {
  const cluster: SignalCluster = {
    agentKey: 'implementer',
    causeKey: 'cause',
    signals: [],
  };

  it('rejects a parametric candidate before planning any delta', () => {
    const result = planImprovement(cluster, {
      improverEnabled: true,
      candidate: { ...candidate, adaptationLocus: 'parametric' },
      candidateText: 'Prefer small functions',
      lockedPolicyKeys: [],
      currentVersions: {},
    });
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });
});
