// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  computeCorroborationBadge,
  planRetractionCascade,
  type BadgeInput,
  type SupportGraph,
  type SupportOrigin,
} from './transitive-retraction-and-badges';

const origin = (originKey: string, over: Partial<SupportOrigin> = {}): SupportOrigin => ({
  originKey,
  synthetic: false,
  withdrawn: false,
  ...over,
});

function graph(
  dependants: Record<string, string[]>,
  origins: Record<string, SupportOrigin[]>,
): SupportGraph {
  return {
    dependants: new Map(Object.entries(dependants)),
    originsByUnit: new Map(Object.entries(origins)),
  };
}

describe('planRetractionCascade', () => {
  it('marks a three-hop chain stale when its only origin is withdrawn', () => {
    const g = graph(
      { A: ['B'], B: ['C'] },
      { A: [origin('S')], B: [origin('S')], C: [origin('S')] },
    );
    const plan = planRetractionCascade(g, ['A'], new Set(['S']));
    expect(plan.staleUnitIds).toEqual(['A', 'B', 'C']);
    expect(plan.visited).toBe(3);
  });

  it('stops at a unit with a second independent origin', () => {
    const g = graph(
      { A: ['B'], B: ['C'] },
      { A: [origin('S')], B: [origin('S'), origin('X')], C: [origin('S')] },
    );
    const plan = planRetractionCascade(g, ['A'], new Set(['S']));
    expect(plan.staleUnitIds).toEqual(['A']);
  });

  it('does not count synthetic origins as support', () => {
    const g = graph(
      { A: ['B'] },
      { A: [origin('S')], B: [origin('S'), origin('gen', { synthetic: true })] },
    );
    expect(planRetractionCascade(g, ['A'], new Set(['S'])).staleUnitIds).toEqual(['A', 'B']);
  });

  it('terminates on a malformed cycle', () => {
    const g = graph({ A: ['B'], B: ['A'] }, { A: [origin('S')], B: [origin('S')] });
    const plan = planRetractionCascade(g, ['A'], new Set(['S']));
    expect(plan.staleUnitIds).toEqual(['A', 'B']);
    expect(plan.visited).toBe(2);
  });
});

describe('computeCorroborationBadge', () => {
  const base: BadgeInput = {
    reviewState: 'accepted',
    upstreamWithdrawn: false,
    verifiedOrigins: [],
    passingDeterministicCheckAtHead: false,
    ownerLockedT1: false,
  };
  const real = (originKey: string, authorityClass: string) => ({
    originKey,
    authorityClass,
    synthetic: false,
  });

  it('quarantines unreviewed, blocked, disputed and withdrawn units even with a lock', () => {
    for (const reviewState of ['unreviewed', 'blocked', 'disputed'] as const) {
      expect(computeCorroborationBadge({ ...base, reviewState, ownerLockedT1: true })).toBe(
        'Quarantine',
      );
    }
    expect(
      computeCorroborationBadge({ ...base, upstreamWithdrawn: true, ownerLockedT1: true }),
    ).toBe('Quarantine');
  });

  it('awards Gold for a passing check or an owner lock', () => {
    expect(computeCorroborationBadge({ ...base, passingDeterministicCheckAtHead: true })).toBe(
      'Gold',
    );
    expect(computeCorroborationBadge({ ...base, ownerLockedT1: true })).toBe('Gold');
  });

  it('awards Silver for two origins across two authority classes', () => {
    expect(
      computeCorroborationBadge({
        ...base,
        verifiedOrigins: [real('a', 'code'), real('b', 'docs')],
      }),
    ).toBe('Silver');
  });

  it('awards Bronze for one origin or two origins of one class', () => {
    expect(computeCorroborationBadge({ ...base, verifiedOrigins: [real('a', 'code')] })).toBe(
      'Bronze',
    );
    expect(
      computeCorroborationBadge({
        ...base,
        verifiedOrigins: [real('a', 'code'), real('b', 'code')],
      }),
    ).toBe('Bronze');
  });

  it('quarantines an accepted unit with no real origin', () => {
    expect(
      computeCorroborationBadge({
        ...base,
        verifiedOrigins: [{ originKey: 'a', authorityClass: 'code', synthetic: true }],
      }),
    ).toBe('Quarantine');
  });
});
