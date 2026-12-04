// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { buildDreamHarness, t3Unit } from './testing/dream-v2-fakes';

const UPGRADE = { fromProfile: 'profile-a', toProfile: 'profile-b' } as const;

function enabled(): ReturnType<typeof buildDreamHarness> {
  return buildDreamHarness({ toggles: { 'brain.t3AutoRetirementProbe': 'on' } });
}

function summaryOf(
  result: Awaited<
    ReturnType<ReturnType<typeof buildDreamHarness>['retirement']['onModelProfileUpgraded']>
  >,
): {
  evaluated: number;
  staged: number;
  retained: number;
} {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('T3 retirement runner', () => {
  it('stages a class B retirement proposal when all three probes pass zero-shot', async () => {
    const h = enabled();
    h.t3Units.units = [t3Unit('t3-a')];
    h.probes.scoresByUnit.set('t3-a', [1, 1, 1]);
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 1, staged: 1, retained: 0 });
    const candidate = h.pipeline.submitted[0];
    expect(candidate?.proposal.op).toBe('DEPRECATE');
    expect(candidate?.proposal.kind).toBe('ku_deprecate');
    expect(candidate?.proposal.riskClass).toBe('B');
    expect(candidate?.proposal.flags).toContain('retire_t3');
    expect(candidate?.proposal.target.unitId).toBe('t3-a');
    expect(h.probes.calls[0]?.modelProfile).toBe('profile-b');
  });

  it('retains the unit when one probe scores below a full pass', async () => {
    const h = enabled();
    h.t3Units.units = [t3Unit('t3-a')];
    h.probes.scoresByUnit.set('t3-a', [1, 1, 0.5]);
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 1, staged: 0, retained: 1 });
    expect(h.pipeline.submitted).toHaveLength(0);
  });

  it('retains a unit whose probe suite has fewer than three probes without probing it', async () => {
    const h = enabled();
    const unit = t3Unit('t3-a');
    h.t3Units.units = [{ ...unit, probes: unit.probes.slice(0, 2) }];
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 1, staged: 0, retained: 1 });
    expect(h.probes.calls).toHaveLength(0);
    expect(h.logger.entries.some((entry) => entry.message === 't3_probe_suite_incomplete')).toBe(
      true,
    );
  });

  it('makes no probe call when the toggle is off', async () => {
    const h = buildDreamHarness();
    h.t3Units.units = [t3Unit('t3-a')];
    h.probes.scoresByUnit.set('t3-a', [1, 1, 1]);
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 0, staged: 0, retained: 0 });
    expect(h.probes.calls).toHaveLength(0);
  });

  it('never probes tier-one, tier-two or locked units', async () => {
    const h = enabled();
    h.t3Units.units = [
      t3Unit('t1', { tier: 'T1' }),
      t3Unit('t2', { tier: 'T2' }),
      t3Unit('locked', { locked: true }),
      t3Unit('untiered', { tier: null }),
    ];
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 0, staged: 0, retained: 0 });
    expect(h.probes.calls).toHaveLength(0);
  });

  it('counts a probe runner failure as retained and keeps evaluating the other units', async () => {
    const h = enabled();
    h.t3Units.units = [t3Unit('t3-a'), t3Unit('t3-b')];
    h.probes.failFor.add('t3-a');
    h.probes.scoresByUnit.set('t3-b', [1, 1, 1]);
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary).toEqual({ evaluated: 2, staged: 1, retained: 1 });
  });

  it('walks every page of tier-three units', async () => {
    const h = enabled();
    h.t3Units.units = Array.from({ length: 120 }, (_, index) => t3Unit(`t3-${index}`));
    const summary = summaryOf(await h.retirement.onModelProfileUpgraded(h.ctx, UPGRADE));
    expect(summary.evaluated).toBe(120);
    expect(summary.retained).toBe(120);
  });
});
