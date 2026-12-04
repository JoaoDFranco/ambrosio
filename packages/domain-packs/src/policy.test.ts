// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { PolicyRule } from '@ambrosio/schemas';

import {
  checkPolicyParity,
  compilePolicyBundle,
  evaluateAppliesWhen,
  type PolicyBundleInput,
} from './policy';

function buildRule(overrides: Partial<PolicyRule> & Pick<PolicyRule, 'id'>): PolicyRule {
  return {
    title: 'Example rule',
    source: 'brainlift/example',
    appliesWhen: 'always',
    check: { deterministic: 'example check', agentic: null },
    severity: 'blocker',
    evidenceRequired: ['diff-hunk'],
    ...overrides,
  };
}

function baseInput(overrides: Partial<PolicyBundleInput> = {}): PolicyBundleInput {
  const featureFlagRule = buildRule({
    id: 'ff-scala-rename',
    appliesWhen: 'diff.touches("**/FeatureFlag.scala")',
  });
  const otherRule = buildRule({
    id: 'ff-other',
    appliesWhen: 'diff.touches("**/Other.scala")',
  });
  return {
    bundleKeys: ['feature-flags'],
    touchedPaths: ['libs/flags/FeatureFlag.scala'],
    labels: [],
    rules: [featureFlagRule, otherRule],
    bundleDefs: {
      'feature-flags': {
        ruleIds: ['ff-scala-rename', 'ff-other'],
        brainlifts: ['feature-flags@r2', 'good-code@r1'],
        conventions: ['libs/models/featureflag'],
      },
    },
    ...overrides,
  };
}

describe('compilePolicyBundle', () => {
  it('includes rules whose diff.touches glob matches touched paths and excludes others', () => {
    const result = compilePolicyBundle(baseInput());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rules).toEqual(['ff-scala-rename']);
      expect(result.value.brainlifts).toEqual(['feature-flags@r2', 'good-code@r1']);
      expect(result.value.conventions).toEqual(['libs/models/featureflag']);
      expect(result.value.bundleHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it('returns the same bundleHash when inputs are shuffled and changes hash when a BrainLift revision changes', () => {
    const stable = compilePolicyBundle(baseInput());
    const baseline = baseInput();
    const shuffled = compilePolicyBundle(
      baseInput({
        rules: [...baseline.rules].reverse(),
        bundleDefs: {
          'feature-flags': {
            ruleIds: ['ff-other', 'ff-scala-rename'],
            brainlifts: ['good-code@r1', 'feature-flags@r2'],
            conventions: ['libs/models/featureflag'],
          },
        },
      }),
    );
    expect(stable.ok).toBe(true);
    expect(shuffled.ok).toBe(true);
    if (stable.ok && shuffled.ok) {
      expect(shuffled.value.bundleHash).toBe(stable.value.bundleHash);
    }

    const revised = compilePolicyBundle(
      baseInput({
        bundleDefs: {
          'feature-flags': {
            ruleIds: ['ff-scala-rename', 'ff-other'],
            brainlifts: ['feature-flags@r3', 'good-code@r1'],
            conventions: ['libs/models/featureflag'],
          },
        },
      }),
    );
    expect(revised.ok).toBe(true);
    if (stable.ok && revised.ok) {
      expect(revised.value.bundleHash).not.toBe(stable.value.bundleHash);
    }
  });

  it('excludes matching blockers that are not reachable from selected bundle definitions', () => {
    const unreachable = buildRule({
      id: 'orphan-blocker',
      severity: 'blocker',
      appliesWhen: 'always',
    });
    const result = compilePolicyBundle(
      baseInput({
        rules: [...baseInput().rules, unreachable],
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rules).not.toContain('orphan-blocker');
    }
  });

  it('returns not_found when a bundle definition key is missing', () => {
    const result = compilePolicyBundle(
      baseInput({
        bundleKeys: ['missing-bundle'],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });
});

describe('locked principles in compilePolicyBundle', () => {
  it('adds the selected T1 principles to the bundle and changes the hash', () => {
    const plain = compilePolicyBundle(baseInput());
    const locked = compilePolicyBundle(
      baseInput({
        lockedPrinciples: {
          included: ['principle-b@r1', 'principle-a@r1'],
          overflow: [],
          ownerChoiceRequired: false,
        },
      }),
    );
    expect(plain.ok && locked.ok).toBe(true);
    if (plain.ok && locked.ok) {
      expect(locked.value.brainlifts).toEqual(
        expect.arrayContaining(['principle-a@r1', 'principle-b@r1']),
      );
      expect(locked.value.bundleHash).not.toBe(plain.value.bundleHash);
    }
  });

  it('fails closed when the T1 budget overflowed and the owner has not chosen', () => {
    const result = compilePolicyBundle(
      baseInput({
        lockedPrinciples: {
          included: ['principle-a@r1'],
          overflow: ['principle-b@r1'],
          ownerChoiceRequired: true,
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('gives writer and reviewer the same T1 set from one compiled bundle', () => {
    const selection = {
      included: ['principle-a@r1', 'principle-b@r1'],
      overflow: [],
      ownerChoiceRequired: false,
    };
    const bundle = compilePolicyBundle(baseInput({ lockedPrinciples: selection }));
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) {
      return;
    }
    const writer = {
      bundleHash: bundle.value.bundleHash,
      brainWatermark: 'wm-1',
      lockedPrinciples: selection.included,
    };
    expect(
      checkPolicyParity(writer, { ...writer, lockedPrinciples: [...selection.included].reverse() })
        .ok,
    ).toBe(true);
    const diverged = checkPolicyParity(writer, {
      ...writer,
      lockedPrinciples: ['principle-a@r1'],
    });
    expect(diverged.ok).toBe(false);
    if (!diverged.ok) {
      expect(diverged.error.code).toBe('invariant_violated');
    }
    expect(checkPolicyParity(writer, { ...writer, lockedPrinciples: undefined }).ok).toBe(false);
  });
});

describe('checkPolicyParity', () => {
  it('returns invariant_violated when bundle hashes or brain watermarks differ or are missing', () => {
    const mismatch = checkPolicyParity(
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { bundleHash: 'sha256:bbb', brainWatermark: 'wm-1' },
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('invariant_violated');
    }

    const watermarkMismatch = checkPolicyParity(
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-2' },
    );
    expect(watermarkMismatch.ok).toBe(false);

    const missing = checkPolicyParity(
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { bundleHash: 'sha256:aaa' },
    );
    expect(missing.ok).toBe(false);

    const okResult = checkPolicyParity(
      { bundleHash: 'sha256:aaa', brainWatermark: 42 },
      { bundleHash: 'sha256:aaa', brainWatermark: 42 },
    );
    expect(okResult.ok).toBe(true);
  });
});

describe('evaluateAppliesWhen', () => {
  it('matches root-level paths and respects single-segment wildcards', () => {
    const rootMatch = evaluateAppliesWhen('diff.touches("**/FeatureFlag.scala")', {
      touchedPaths: ['FeatureFlag.scala'],
      labels: [],
    });
    expect(rootMatch.ok).toBe(true);
    if (rootMatch.ok) {
      expect(rootMatch.value).toBe(true);
    }

    const singleStar = evaluateAppliesWhen('diff.touches("lib/*.scala")', {
      touchedPaths: ['lib/Flag.scala'],
      labels: [],
    });
    expect(singleStar.ok).toBe(true);
    if (singleStar.ok) {
      expect(singleStar.value).toBe(true);
    }
    const noCrossDirectory = evaluateAppliesWhen('diff.touches("lib/*.scala")', {
      touchedPaths: ['lib/nested/Flag.scala'],
      labels: [],
    });
    expect(noCrossDirectory.ok).toBe(true);
    if (noCrossDirectory.ok) {
      expect(noCrossDirectory.value).toBe(false);
    }

    const questionMark = evaluateAppliesWhen('diff.touches("a?c.txt")', {
      touchedPaths: ['abc.txt'],
      labels: [],
    });
    expect(questionMark.ok).toBe(true);
    if (questionMark.ok) {
      expect(questionMark.value).toBe(true);
    }
  });

  it('returns validation_failed for an unknown predicate', () => {
    const result = evaluateAppliesWhen('diff.unknownPredicate()', {
      touchedPaths: [],
      labels: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed from compilePolicyBundle naming the offending rule', () => {
    const badRule = buildRule({
      id: 'bad-applies',
      appliesWhen: 'diff.unknownPredicate()',
    });
    const result = compilePolicyBundle(
      baseInput({
        rules: [badRule],
        bundleDefs: {
          'feature-flags': { ruleIds: ['bad-applies'] },
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details).toMatchObject({ ruleId: 'bad-applies' });
    }
  });
});
