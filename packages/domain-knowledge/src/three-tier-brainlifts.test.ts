// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  assertTierChange,
  selectT1ForBundle,
  t3RetirementDecision,
  type TierChangeInput,
} from './three-tier-brainlifts';

const lockedT1 = { locked: true, tier: 'T1' } as const;

function change(overrides: Partial<TierChangeInput>): TierChangeInput {
  return {
    flavour: 'core/brainlift',
    from: lockedT1,
    to: lockedT1,
    actor: 'machine',
    statementChanged: false,
    change: 'edit',
    ...overrides,
  };
}

describe('assertTierChange', () => {
  it('rejects every machine change to a locked T1 principle', () => {
    for (const kind of ['edit', 'decay', 'outcome_weight', 'deprecate', 'unlock'] as const) {
      const result = assertTierChange(
        change({
          change: kind,
          statementChanged: kind === 'edit',
          to: kind === 'unlock' ? { locked: false, tier: 'T1' } : lockedT1,
        }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('invariant_violated');
      }
    }
  });

  it('lets a machine add a question or counter-evidence without touching the statement', () => {
    expect(assertTierChange(change({ change: 'question' })).ok).toBe(true);
    expect(assertTierChange(change({ change: 'counter_evidence' })).ok).toBe(true);
    expect(
      assertTierChange(change({ change: 'counter_evidence', statementChanged: true })).ok,
    ).toBe(false);
  });

  it('lets an owner edit and unlock a locked T1 principle', () => {
    expect(
      assertTierChange(
        change({ actor: 'owner', change: 'unlock', to: { locked: false, tier: 'T1' } }),
      ).ok,
    ).toBe(true);
  });

  it('rejects T1 or locked state on a flavour that is not normative', () => {
    const result = assertTierChange(
      change({ flavour: 'core/runbook', actor: 'owner', from: { locked: false, tier: null } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(
      assertTierChange(
        change({
          flavour: 'core/runbook',
          actor: 'owner',
          from: { locked: false, tier: null },
          to: { locked: false, tier: 'T2' },
        }),
      ).ok,
    ).toBe(true);
  });

  it('rejects a machine locking a principle or promoting it to T1', () => {
    const result = assertTierChange(
      change({ from: { locked: false, tier: 'T2' }, to: { locked: true, tier: 'T1' } }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a machine unlocking a locked T2 principle', () => {
    const result = assertTierChange(
      change({
        from: { locked: true, tier: 'T2' },
        to: { locked: false, tier: 'T2' },
        change: 'unlock',
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects machine edits, decay and retier on an unlocked T1 principle', () => {
    const from = { locked: false, tier: 'T1' as const };
    for (const kind of ['edit', 'decay', 'retier'] as const) {
      const result = assertTierChange(
        change({
          from,
          to: kind === 'retier' ? { locked: false, tier: 'T2' } : from,
          change: kind,
          statementChanged: kind === 'edit',
        }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('invariant_violated');
      }
    }
  });
});

describe('selectT1ForBundle', () => {
  it('includes everything that fits in 1000 tokens', () => {
    const selection = selectT1ForBundle([
      { id: 'a', tokens: 600, ownerRank: 1 },
      { id: 'b', tokens: 400, ownerRank: 2 },
    ]);
    expect(selection).toEqual({ included: ['a', 'b'], overflow: [], ownerChoiceRequired: false });
  });

  it('reports overflow and requires an owner choice instead of dropping silently', () => {
    const selection = selectT1ForBundle([
      { id: 'b', tokens: 400, ownerRank: 2 },
      { id: 'a', tokens: 600, ownerRank: 1 },
      { id: 'c', tokens: 1, ownerRank: 3 },
    ]);
    expect(selection.included).toEqual(['a', 'b']);
    expect(selection.overflow).toEqual(['c']);
    expect(selection.ownerChoiceRequired).toBe(true);
  });
});

describe('t3RetirementDecision', () => {
  it('retires only after three perfect probes', () => {
    expect(t3RetirementDecision([1, 1, 1])).toBe('retire');
    expect(t3RetirementDecision([1, 1, 0.9])).toBe('retain');
    expect(t3RetirementDecision([1, 1])).toBe('retain');
    expect(t3RetirementDecision([1, 1, 1, 1])).toBe('retain');
  });
});
