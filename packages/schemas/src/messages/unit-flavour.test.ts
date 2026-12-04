// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { MEMORY_TYPES, UnitFlavour } from './unit-flavour';

const exampleFlavour = {
  key: 'core/feature-flag',
  memoryType: 'semantic',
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

describe('unit-flavour', () => {
  it('accepts the core/feature-flag example', () => {
    expect(Value.Check(UnitFlavour, exampleFlavour)).toBe(true);
  });

  it('allows meta memory type, null halfLifeDays, empty dok and curation metadata', () => {
    expect(
      Value.Check(UnitFlavour, {
        ...exampleFlavour,
        key: 'meta/question',
        memoryType: 'meta',
        halfLifeDays: null,
        dok: [],
        curationReviewDays: 365,
        requiresHumanAuthorship: true,
      }),
    ).toBe(true);
    expect(MEMORY_TYPES).toContain('normative');
  });

  it('rejects duplicate dok values and invalid memory types', () => {
    expect(Value.Check(UnitFlavour, { ...exampleFlavour, dok: [1, 1] })).toBe(false);
    expect(Value.Check(UnitFlavour, { ...exampleFlavour, memoryType: 'invalid' })).toBe(false);
  });
});
