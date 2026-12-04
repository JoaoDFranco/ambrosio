// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  NON_EVIDENCE_SIGNALS,
  applyOutcome,
  computeCleanOutcomeUsage,
  recordSignal,
  shouldRecordOutcomeUse,
} from './outcome-verification';

const NOW = new Date('2025-06-01T00:00:00Z');
const DAY = 86_400_000;

describe('recordSignal', () => {
  it('leaves evidence, ledger and verification untouched across 100 seeded signals', () => {
    let seed = 7;
    for (let index = 0; index < 100; index += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      const kind = NON_EVIDENCE_SIGNALS[seed % NON_EVIDENCE_SIGNALS.length];
      expect(kind).toBeDefined();
      if (kind !== undefined) {
        expect(recordSignal(kind)).toEqual({ evidence: 0, ledger: 0, refreshVerifiedAt: false });
      }
    }
  });
});

describe('shouldRecordOutcomeUse', () => {
  const all = {
    verificationMode: 'outcome',
    citedInStepOutput: true,
    independentCheck: 'ci',
  } as const;

  it('records only when mode, citation and an independent check all hold', () => {
    expect(shouldRecordOutcomeUse(all)).toBe(true);
    expect(shouldRecordOutcomeUse({ ...all, verificationMode: 'truth' })).toBe(false);
    expect(shouldRecordOutcomeUse({ ...all, verificationMode: 'owner' })).toBe(false);
    expect(shouldRecordOutcomeUse({ ...all, citedInStepOutput: false })).toBe(false);
    expect(shouldRecordOutcomeUse({ ...all, independentCheck: null })).toBe(false);
  });
});

describe('applyOutcome', () => {
  const fresh = { status: 'current', lastPassAt: new Date(NOW.getTime() - 10 * DAY) } as const;

  it('disputes a unit on one failure and proposes a check and repair', () => {
    expect(applyOutcome(fresh, { passed: false }, 90, NOW)).toEqual({
      status: 'disputed',
      proposal: 'check_repair',
    });
  });

  it('leaves a unit unchanged after a pass', () => {
    expect(applyOutcome(fresh, { passed: true }, 90, NOW)).toEqual({
      status: 'unchanged',
      proposal: null,
    });
  });

  it('marks a unit stale when no pass falls inside the half-life', () => {
    const old = { status: 'current', lastPassAt: new Date(NOW.getTime() - 91 * DAY) } as const;
    expect(applyOutcome(old, null, 90, NOW).status).toBe('stale');
    expect(applyOutcome({ status: 'current', lastPassAt: null }, null, 90, NOW).status).toBe(
      'stale',
    );
  });

  it('keeps a unit with a recent pass or without decay', () => {
    expect(applyOutcome(fresh, null, 90, NOW).status).toBe('unchanged');
    expect(applyOutcome({ status: 'current', lastPassAt: null }, null, null, NOW).status).toBe(
      'unchanged',
    );
  });
});

describe('computeCleanOutcomeUsage', () => {
  it('follows the logarithmic formula at 0, 10 and 1000 work items', () => {
    expect(computeCleanOutcomeUsage(0)).toBe(0);
    expect(computeCleanOutcomeUsage(10)).toBeCloseTo(Math.log(11) / Math.log(11), 10);
    expect(computeCleanOutcomeUsage(1000)).toBe(1);
    expect(computeCleanOutcomeUsage(2)).toBeCloseTo(Math.log(3) / Math.log(11), 10);
  });

  it('treats negative or non-finite counts as zero', () => {
    expect(computeCleanOutcomeUsage(-4)).toBe(0);
    expect(computeCleanOutcomeUsage(Number.NaN)).toBe(0);
  });
});
