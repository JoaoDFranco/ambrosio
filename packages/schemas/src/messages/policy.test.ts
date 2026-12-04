// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { POLICY_SEVERITIES, PolicyBundle, PolicyRule } from './policy';

const exampleRule = {
  id: 'ff-003',
  title: 'Never rename an existing feature flag',
  source: 'brainlift/feature-flags-at-acme',
  appliesWhen: 'diff.touches("**/FeatureFlag.scala")',
  check: {
    deterministic:
      'no removed case object whose name reappears with a different name in the same diff',
    agentic: null,
  },
  severity: 'blocker',
  evidenceRequired: ['diff-hunk'],
};

describe('policy', () => {
  it('accepts the ff-003 rule', () => {
    expect(Value.Check(PolicyRule, exampleRule)).toBe(true);
  });

  it('rejects rules whose check has both deterministic and agentic null', () => {
    expect(
      Value.Check(PolicyRule, {
        ...exampleRule,
        check: { deterministic: null, agentic: null },
      }),
    ).toBe(false);
  });

  it('accepts bundles with sha256 bundleHash', () => {
    expect(
      Value.Check(PolicyBundle, {
        bundleHash: `sha256:${'a'.repeat(64)}`,
        rules: ['ff-003'],
        brainlifts: ['acme.policy.feature-flags@r1'],
        conventions: ['libs/models/featureflag'],
      }),
    ).toBe(true);
    expect(POLICY_SEVERITIES).toEqual(['blocker', 'important', 'nit']);
  });
});
