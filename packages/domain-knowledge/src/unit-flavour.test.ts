// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_HALF_LIFE_DAYS,
  flavourHalfLifeDays,
  validateFlavourDefinition,
  validateUnitBody,
} from './unit-flavour';

const featureFlagFlavour = {
  key: 'core/feature-flag',
  memoryType: 'semantic' as const,
  schema: {
    required: ['flagName', 'gates', 'scope', 'default', 'ownerTeam'],
    properties: {
      flagName: { type: 'string' },
      gates: { type: 'string' },
      scope: { enum: ['org', 'project', 'fractional'] },
      default: { enum: ['off', 'on'] },
      ownerTeam: { type: 'string' },
      cleanupTicket: { type: 'string' },
    },
  },
  verification: {
    method: 'code-anchor',
    anchor: 'libs/models/featureflag/**/FeatureFlag.scala',
  },
  halfLifeDays: 60,
  authority: { code: 1.0, tests: 0.9, doc: 0.5, meeting: 0.4, slack: 0.3 },
  dok: [1, 2],
  template: 'book/feature-flag',
  extractors: ['pr-diff', 'doc', 'meeting-note'],
};

describe('validateFlavourDefinition', () => {
  it('accepts the feature-flag example and rejects authority weight above one', () => {
    const valid = validateFlavourDefinition(featureFlagFlavour);
    expect(valid.ok).toBe(true);

    const invalidAuthority = validateFlavourDefinition({
      ...featureFlagFlavour,
      authority: { ...featureFlagFlavour.authority, code: 1.2 },
    });
    expect(invalidAuthority.ok).toBe(false);
    if (!invalidAuthority.ok) {
      expect(invalidAuthority.error.code).toBe('validation_failed');
    }
  });
});

describe('validateUnitBody', () => {
  it('reports field paths when required fields are missing or enums fail', () => {
    const missingOwner = validateUnitBody(
      featureFlagFlavour,
      {
        flagName: 'dark-mode',
        gates: 'ui',
        scope: 'org',
        default: 'off',
      },
      1,
    );
    expect(missingOwner.ok).toBe(false);
    if (!missingOwner.ok) {
      expect(missingOwner.error.message).toContain('ownerTeam');
    }

    const invalidScope = validateUnitBody(
      featureFlagFlavour,
      {
        flagName: 'dark-mode',
        gates: 'ui',
        scope: 'global',
        default: 'off',
        ownerTeam: 'platform',
      },
      1,
    );
    expect(invalidScope.ok).toBe(false);
    if (!invalidScope.ok) {
      expect(invalidScope.error.message).toContain('scope');
    }
  });

  it('rejects dok levels outside the flavour dok list', () => {
    const invalidDok = validateUnitBody(
      featureFlagFlavour,
      {
        flagName: 'dark-mode',
        gates: 'ui',
        scope: 'org',
        default: 'off',
        ownerTeam: 'platform',
      },
      3,
    );
    expect(invalidDok.ok).toBe(false);
    if (!invalidDok.ok) {
      expect(invalidDok.error.message).toContain('dok');
    }
  });
});

describe('DEFAULT_HALF_LIFE_DAYS', () => {
  it('matches catalogue defaults for representative flavours', () => {
    expect(DEFAULT_HALF_LIFE_DAYS['code-map']).toBe(30);
    expect(DEFAULT_HALF_LIFE_DAYS['business-rule']).toBe(180);
    expect(DEFAULT_HALF_LIFE_DAYS['meeting-note']).toBeNull();
    expect(
      flavourHalfLifeDays({
        ...featureFlagFlavour,
        halfLifeDays: null,
        key: 'core/business-rule',
      }),
    ).toBe(180);
  });
});

describe('validateFlavourDefinition for v2 flavours', () => {
  const v2 = {
    key: featureFlagFlavour.key,
    memoryType: featureFlagFlavour.memoryType,
    schema: featureFlagFlavour.schema,
    verification: featureFlagFlavour.verification,
    halfLifeDays: featureFlagFlavour.halfLifeDays,
    dok: featureFlagFlavour.dok,
    template: featureFlagFlavour.template,
    extractors: featureFlagFlavour.extractors,
    verificationMode: 'truth' as const,
    ordering: 'commit-sha' as const,
    timePrecisionRule: 'required' as const,
    outcomeContractRequired: false,
  };

  it('accepts a v2 flavour without authority weights', () => {
    expect(validateFlavourDefinition(v2).ok).toBe(true);
  });

  it('rejects an outcome flavour that does not require an outcome contract', () => {
    expect(validateFlavourDefinition({ ...v2, verificationMode: 'outcome' as const }).ok).toBe(
      false,
    );
  });

  it('rejects an outcome contract that the schema does not declare', () => {
    const result = validateFlavourDefinition({
      ...v2,
      verificationMode: 'outcome' as const,
      outcomeContractRequired: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('failureCondition');
    }
  });

  it('rejects an unknown data semantics requirement', () => {
    expect(validateFlavourDefinition({ ...v2, dataSemantics: { required: ['colour'] } }).ok).toBe(
      false,
    );
    expect(validateFlavourDefinition({ ...v2, dataSemantics: { required: ['unit'] } }).ok).toBe(
      true,
    );
  });

  it('falls back to the catalogue half-life for a v2 flavour without one', () => {
    expect(
      flavourHalfLifeDays({ ...v2, key: 'core/scope-description', halfLifeDays: null }),
    ).toBe(365);
  });
});
