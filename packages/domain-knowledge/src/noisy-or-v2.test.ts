// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  SYNTHETIC_ONLY_FLAG,
  assertAcceptable,
  continuityFlags,
  isHighImpact,
  supportScore,
  type SupportEvidence,
} from './noisy-or-v2';

function evidence(partial: Partial<SupportEvidence> & { originKey: string }): SupportEvidence {
  return {
    authorityClass: 'code',
    weight: 0.5,
    stance: 'supports',
    withdrawn: false,
    ...partial,
  };
}

describe('supportScore', () => {
  it('counts copies of one origin once', () => {
    const result = supportScore([
      evidence({ originKey: 'a', weight: 0.5 }),
      evidence({ originKey: 'a', weight: 0.5 }),
      evidence({ originKey: 'a', weight: 0.4 }),
    ]);
    expect(result.score).toBeCloseTo(0.5);
    expect(result.originCount).toBe(1);
  });

  it('combines two origins', () => {
    const result = supportScore([
      evidence({ originKey: 'a', weight: 0.5 }),
      evidence({ originKey: 'b', weight: 0.6 }),
    ]);
    expect(result.score).toBeCloseTo(0.8);
    expect(result.originCount).toBe(2);
  });

  it('ignores withdrawn, contradicting and mentioning evidence', () => {
    const result = supportScore([
      evidence({ originKey: 'a', weight: 0.5 }),
      evidence({ originKey: 'b', weight: 0.9, withdrawn: true }),
      evidence({ originKey: 'c', weight: 0.9, stance: 'contradicts' }),
      evidence({ originKey: 'd', weight: 0.9, stance: 'mentions' }),
    ]);
    expect(result.score).toBeCloseTo(0.5);
    expect(result.originCount).toBe(1);
  });

  it('scores nothing and reports synthetic-only for no live support', () => {
    expect(supportScore([])).toEqual({ score: 0, originCount: 0, syntheticOnly: false });
  });

  it('clamps weights into the unit interval', () => {
    expect(supportScore([evidence({ originKey: 'a', weight: 7 })]).score).toBe(1);
    expect(supportScore([evidence({ originKey: 'a', weight: -2 })]).score).toBe(0);
  });
});

describe('assertAcceptable', () => {
  const base = { highImpact: false, hasPassingCheck: false, humanAuthored: false };

  it('rejects synthetic-only support with invariant_violated', () => {
    const result = assertAcceptable({
      ...base,
      evidence: [evidence({ originKey: 'a', authorityClass: 'synthetic', weight: 0.2 })],
    });
    expect(result.ok ? null : result.error.code).toBe('invariant_violated');
  });

  it('rejects empty support for machine-authored units', () => {
    const result = assertAcceptable({ ...base, evidence: [] });
    expect(result.ok ? null : result.error.code).toBe('invariant_violated');
  });

  it('allows human-authored units with no live supporting evidence', () => {
    expect(assertAcceptable({ ...base, humanAuthored: true, evidence: [] }).ok).toBe(true);
  });

  it('accepts ordinary support from one origin', () => {
    expect(assertAcceptable({ ...base, evidence: [evidence({ originKey: 'a' })] }).ok).toBe(true);
  });

  it('requires two non-synthetic origins for a high-impact unit', () => {
    const one = assertAcceptable({
      ...base,
      highImpact: true,
      evidence: [
        evidence({ originKey: 'a' }),
        evidence({ originKey: 'b', authorityClass: 'synthetic', weight: 0.2 }),
      ],
    });
    expect(one.ok ? null : one.error.code).toBe('precondition_failed');
    const two = assertAcceptable({
      ...base,
      highImpact: true,
      evidence: [evidence({ originKey: 'a' }), evidence({ originKey: 'b', authorityClass: 'pr' })],
    });
    expect(two.ok).toBe(true);
  });

  it('lets a passing check or human authorship satisfy the high-impact rule', () => {
    const evidenceList = [evidence({ originKey: 'a' })];
    expect(
      assertAcceptable({
        evidence: evidenceList,
        highImpact: true,
        hasPassingCheck: true,
        humanAuthored: false,
      }).ok,
    ).toBe(true);
    expect(
      assertAcceptable({
        evidence: evidenceList,
        highImpact: true,
        hasPassingCheck: false,
        humanAuthored: true,
      }).ok,
    ).toBe(true);
  });
});

describe('isHighImpact', () => {
  it('flags listed flavours, high-risk scopes and the top decile', () => {
    expect(isHighImpact({ flavour: 'decision', highRiskScope: false, valuePercentile: 0 })).toBe(
      true,
    );
    expect(isHighImpact({ flavour: 'concept', highRiskScope: true, valuePercentile: 0 })).toBe(
      true,
    );
    expect(isHighImpact({ flavour: 'concept', highRiskScope: false, valuePercentile: 0.9 })).toBe(
      true,
    );
    expect(isHighImpact({ flavour: 'concept', highRiskScope: false, valuePercentile: 0.89 })).toBe(
      false,
    );
  });
});

describe('continuityFlags', () => {
  it('flags a unit whose live evidence is synthetic only', () => {
    expect(
      continuityFlags([
        evidence({ originKey: 'a', authorityClass: 'synthetic' }),
        evidence({ originKey: 'b', withdrawn: true }),
      ]),
    ).toEqual([SYNTHETIC_ONLY_FLAG]);
  });

  it('adds no flag while non-synthetic support remains', () => {
    expect(continuityFlags([evidence({ originKey: 'a' })])).toEqual([]);
  });
});
