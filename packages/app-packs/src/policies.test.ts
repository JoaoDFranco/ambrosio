// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { PolicyRule } from '@ambrosio/schemas';

import type { PolicyCompilationContext, PolicyPorts } from './ports/packs';
import { PolicyService } from './policies';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: WORKSPACE,
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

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

function buildPorts(context: PolicyCompilationContext): PolicyPorts {
  return {
    policies: {
      loadCompilationContext: () => Promise.resolve(ok(context)),
      repoPolicyBundles: () => Promise.resolve(ok(Object.freeze([]))),
      flavourPolicyBundles: () => Promise.resolve(ok(Object.freeze([]))),
    },
  };
}

function policyContext(): PolicyCompilationContext {
  const featureFlagRule = buildRule({
    id: 'ff-scala-rename',
    appliesWhen: 'diff.touches("**/FeatureFlag.scala")',
  });
  const otherRule = buildRule({
    id: 'ff-other',
    appliesWhen: 'diff.touches("**/Other.scala")',
  });
  return {
    rules: [featureFlagRule, otherRule],
    bundleDefs: {
      'feature-flags': {
        ruleIds: ['ff-scala-rename', 'ff-other'],
        brainlifts: ['feature-flags@r2', 'good-code@r1'],
        conventions: ['libs/models/featureflag'],
      },
    },
  };
}

describe('PolicyService', () => {
  it('returns the same bundleHash for shuffled inputs and changes hash when a rule id changes', async () => {
    const orderedContext = policyContext();
    const shuffledContext: PolicyCompilationContext = {
      rules: [...orderedContext.rules].reverse(),
      bundleDefs: {
        'feature-flags': {
          ruleIds: ['ff-other', 'ff-scala-rename'],
          brainlifts: ['good-code@r1', 'feature-flags@r2'],
          conventions: ['libs/models/featureflag'],
        },
      },
    };
    const ordered = new PolicyService(buildDeps(), buildPorts(orderedContext));
    const shuffled = new PolicyService(buildDeps(), buildPorts(shuffledContext));

    const first = await ordered.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: ['libs/flags/FeatureFlag.scala'],
      labels: [],
    });
    const second = await shuffled.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: ['libs/flags/FeatureFlag.scala'],
      labels: [],
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.bundleHash).toBe(first.value.bundleHash);
      expect(first.value.bundleHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }

    const changedContext: PolicyCompilationContext = {
      ...policyContext(),
      bundleDefs: {
        'feature-flags': {
          ruleIds: ['ff-scala-rename', 'ff-other', 'ff-extra'],
          brainlifts: ['feature-flags@r2', 'good-code@r1'],
          conventions: ['libs/models/featureflag'],
        },
      },
      rules: [...policyContext().rules, buildRule({ id: 'ff-extra', appliesWhen: 'always' })],
    };
    const changedPorts = buildPorts(changedContext);
    const changed = await new PolicyService(buildDeps(), changedPorts).bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: ['libs/flags/FeatureFlag.scala'],
      labels: [],
    });
    expect(changed.ok).toBe(true);
    if (first.ok && changed.ok) {
      expect(changed.value.bundleHash).not.toBe(first.value.bundleHash);
    }
  });

  it('returns invariant_violated when bundle hashes or watermarks differ or are missing', async () => {
    const service = new PolicyService(buildDeps(), buildPorts(policyContext()));

    const mismatch = await service.checkParity(
      ctx,
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { bundleHash: 'sha256:bbb', brainWatermark: 'wm-1' },
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('invariant_violated');
      expect(mismatch.error.details?.writerBundleHash).toBe('sha256:aaa');
      expect(mismatch.error.details?.reviewerBundleHash).toBe('sha256:bbb');
    }

    const watermarkOnly = await service.checkParity(
      ctx,
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-2' },
    );
    expect(watermarkOnly.ok).toBe(false);
    if (!watermarkOnly.ok) {
      expect(watermarkOnly.error.code).toBe('invariant_violated');
      expect(watermarkOnly.error.details?.writerBundleHash).toBe('sha256:aaa');
      expect(watermarkOnly.error.details?.reviewerBundleHash).toBe('sha256:aaa');
      expect(watermarkOnly.error.details?.writerWatermark).toBe('wm-1');
      expect(watermarkOnly.error.details?.reviewerWatermark).toBe('wm-2');
    }

    const missingHash = await service.checkParity(
      ctx,
      { bundleHash: 'sha256:aaa', brainWatermark: 'wm-1' },
      { brainWatermark: 'wm-1' },
    );
    expect(missingHash.ok).toBe(false);
    if (!missingHash.ok) {
      expect(missingHash.error.code).toBe('invariant_violated');
      expect(missingHash.error.details?.writerBundleHash).toBe('sha256:aaa');
      expect(missingHash.error.details?.reviewerBundleHash).toBeUndefined();
      expect(missingHash.error.details?.writerWatermark).toBe('wm-1');
      expect(missingHash.error.details?.reviewerWatermark).toBe('wm-1');
    }
  });

  it('getBundle returns a stable sha256 hash for a named bundle and not_found for unknown keys', async () => {
    const service = new PolicyService(buildDeps(), buildPorts(policyContext()));
    const first = await service.getBundle(ctx, 'feature-flags');
    const second = await service.getBundle(ctx, 'feature-flags');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value.bundleHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(second.value.bundleHash).toBe(first.value.bundleHash);
    }
    const missing = await service.getBundle(ctx, 'no-such-bundle');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('not_found');
    }
  });

  it('bundleFor yields different bundleHash values for different bundle key sets', async () => {
    const context = policyContext();
    const extendedContext: PolicyCompilationContext = {
      ...context,
      bundleDefs: {
        ...context.bundleDefs,
        'other-bundle': {
          ruleIds: ['ff-other'],
          brainlifts: ['other@r1'],
          conventions: ['other/path'],
        },
      },
    };
    const service = new PolicyService(buildDeps(), buildPorts(extendedContext));
    const forFlags = await service.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: ['libs/flags/FeatureFlag.scala'],
      labels: [],
    });
    const forOther = await service.bundleFor(ctx, {
      bundleKeys: ['other-bundle'],
      touchedPaths: ['libs/flags/FeatureFlag.scala'],
      labels: [],
    });
    expect(forFlags.ok).toBe(true);
    expect(forOther.ok).toBe(true);
    if (forFlags.ok && forOther.ok) {
      expect(forFlags.value.bundleHash).not.toBe(forOther.value.bundleHash);
    }
  });

  it('bundleFor passes the locked principle selection into the compiled bundle', async () => {
    const context: PolicyCompilationContext = {
      ...policyContext(),
      lockedPrinciples: {
        included: ['principle-a@r1'],
        overflow: [],
        ownerChoiceRequired: false,
      },
    };
    const service = new PolicyService(buildDeps(), buildPorts(context));
    const result = await service.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: [],
      labels: [],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.brainlifts).toContain('principle-a@r1');
    }

    const overflowing = new PolicyService(
      buildDeps(),
      buildPorts({
        ...context,
        lockedPrinciples: {
          included: [],
          overflow: ['principle-a@r1'],
          ownerChoiceRequired: true,
        },
      }),
    );
    const refused = await overflowing.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: [],
      labels: [],
    });
    expect(refused.ok).toBe(false);
  });

  it('returns not_found for an unknown rule id and validation_failed for an invalid appliesWhen', async () => {
    const missingRuleContext: PolicyCompilationContext = {
      rules: policyContext().rules,
      bundleDefs: {
        'feature-flags': {
          ruleIds: ['missing-rule'],
        },
      },
    };
    const missingService = new PolicyService(buildDeps(), buildPorts(missingRuleContext));
    const notFound = await missingService.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: [],
      labels: [],
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('not_found');
    }

    const badRule = buildRule({
      id: 'bad-applies',
      appliesWhen: 'diff.unknownPredicate()',
    });
    const invalidContext: PolicyCompilationContext = {
      rules: [badRule],
      bundleDefs: {
        'feature-flags': { ruleIds: ['bad-applies'] },
      },
    };
    const invalidService = new PolicyService(buildDeps(), buildPorts(invalidContext));
    const invalid = await invalidService.bundleFor(ctx, {
      bundleKeys: ['feature-flags'],
      touchedPaths: ['any/path'],
      labels: [],
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe('validation_failed');
    }
  });
});
