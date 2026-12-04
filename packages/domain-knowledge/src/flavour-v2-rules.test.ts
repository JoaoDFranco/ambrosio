// SPDX-License-Identifier: Apache-2.0
import type { UnitFlavour } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  FLAVOUR_V2_TABLE,
  NO_FAILURE_CONDITION_FLAG,
  expandPrecision,
  flavourRule,
  outcomeCompleteness,
  upgradeFlavourV1,
  validateOutcomeContract,
} from './flavour-v2-rules';

const EXPECTED: readonly (readonly [string, string, string, string, boolean])[] = [
  ['meeting-note', 'truth', 'none', 'required', false],
  ['discussion', 'truth', 'none', 'default-instant', false],
  ['conversation', 'truth', 'none', 'default-instant', false],
  ['run-record', 'truth', 'none', 'default-instant', false],
  ['pr-record', 'truth', 'none', 'default-instant', false],
  ['concept', 'truth', 'none', 'default-instant', false],
  ['product-behaviour', 'truth', 'none', 'required', false],
  ['business-rule', 'truth', 'none', 'required', false],
  ['metric-definition', 'truth', 'schema-version', 'required', false],
  ['data-asset', 'truth', 'schema-version', 'required', false],
  ['system-component', 'truth', 'commit-sha', 'default-instant', false],
  ['data-flow', 'truth', 'commit-sha', 'default-instant', false],
  ['dependency', 'truth', 'commit-sha', 'required', false],
  ['feature-flag', 'truth', 'commit-sha', 'required', false],
  ['decision', 'truth', 'decision-date', 'required', false],
  ['code-guide', 'truth', 'commit-sha', 'default-instant', false],
  ['code-map', 'truth', 'commit-sha', 'default-instant', false],
  ['how-to', 'outcome', 'commit-sha', 'default-instant', true],
  ['runbook', 'outcome', 'commit-sha', 'default-instant', true],
  ['pitfall', 'outcome', 'commit-sha', 'default-instant', true],
  ['query-example', 'outcome', 'schema-version', 'default-instant', true],
  ['brainlift', 'owner', 'none', 'unused', false],
  ['policy-rule', 'owner', 'none', 'unused', false],
  ['point-of-view', 'owner', 'none', 'unused', false],
  ['insight', 'owner', 'none', 'unused', false],
  ['question', 'truth', 'none', 'default-instant', false],
  ['literature-note', 'truth', 'none', 'default-instant', false],
  ['scope-description', 'truth', 'none', 'default-instant', false],
  ['finding', 'truth', 'none', 'required', false],
];

describe('FLAVOUR_V2_TABLE', () => {
  it.each(EXPECTED)(
    '%s has mode %s, ordering %s, precision %s',
    (name, mode, ordering, precision, outcome) => {
      expect(FLAVOUR_V2_TABLE[name]).toMatchObject({ mode, ordering, precision, outcome });
    },
  );

  it('lists exactly the expected flavours', () => {
    expect(Object.keys(FLAVOUR_V2_TABLE).sort()).toEqual(EXPECTED.map((row) => row[0]).sort());
  });

  it('gives dependency a secondary deployment ordering', () => {
    expect(FLAVOUR_V2_TABLE['dependency']?.secondaryOrdering).toBe('deployment');
  });
});

describe('flavourRule', () => {
  it('finds a rule with or without the namespace prefix', () => {
    const bare = flavourRule('runbook');
    const prefixed = flavourRule('core/runbook');
    expect(bare.ok && prefixed.ok && bare.value === prefixed.value).toBe(true);
  });

  it('returns not_found for an unknown flavour', () => {
    const result = flavourRule('core/unknown-thing');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });
});

describe('upgradeFlavourV1', () => {
  const v1: UnitFlavour = {
    key: 'core/metric-definition',
    memoryType: 'semantic',
    schema: { required: ['formula'], properties: { formula: { type: 'string' } } },
    verification: { method: 'schema-code-or-owner' },
    halfLifeDays: 120,
    authority: { code: 1, tests: 0.9, doc: 0.5, meeting: 0.4, slack: 0.3 },
    dok: [1],
    template: 'book/metric-definition',
    extractors: [],
  };

  it('drops authority and adds the table fields and data semantics requirements', () => {
    const upgraded = upgradeFlavourV1(v1);
    expect('authority' in upgraded).toBe(false);
    expect(upgraded.verificationMode).toBe('truth');
    expect(upgraded.ordering).toBe('schema-version');
    expect(upgraded.timePrecisionRule).toBe('required');
    expect(upgraded.dataSemantics?.required).toContain('canonicalSource');
  });

  it('falls back to a truth flavour with no ordering for an unlisted key', () => {
    const upgraded = upgradeFlavourV1({ ...v1, key: 'org/custom-note' });
    expect(upgraded).toMatchObject({
      verificationMode: 'truth',
      ordering: 'none',
      timePrecisionRule: 'default-instant',
      outcomeContractRequired: false,
    });
  });
});

describe('expandPrecision', () => {
  const iso = (value: string, precision: 'year' | 'month' | 'day' | 'instant'): string[] => {
    const result = expandPrecision(value, precision);
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    return [result.value.start.toISOString(), result.value.end.toISOString()];
  };

  it('expands a year to the whole year', () => {
    expect(iso('2025', 'year')).toEqual(['2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z']);
  });

  it('expands a month, including December and a leap February', () => {
    expect(iso('2025-02', 'month')).toEqual([
      '2025-02-01T00:00:00.000Z',
      '2025-03-01T00:00:00.000Z',
    ]);
    expect(iso('2024-02', 'month')).toEqual([
      '2024-02-01T00:00:00.000Z',
      '2024-03-01T00:00:00.000Z',
    ]);
    expect(iso('2025-12', 'month')).toEqual([
      '2025-12-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('expands a day to 24 hours, including a leap day and month end', () => {
    expect(iso('2024-02-29', 'day')).toEqual([
      '2024-02-29T00:00:00.000Z',
      '2024-03-01T00:00:00.000Z',
    ]);
    expect(iso('2025-01-31', 'day')).toEqual([
      '2025-01-31T00:00:00.000Z',
      '2025-02-01T00:00:00.000Z',
    ]);
  });

  it('expands an instant to one millisecond', () => {
    expect(iso('2025-03-01T10:00:00.000Z', 'instant')).toEqual([
      '2025-03-01T10:00:00.000Z',
      '2025-03-01T10:00:00.001Z',
    ]);
  });

  it.each([
    ['25', 'year'],
    ['2025-13', 'month'],
    ['2025-00', 'month'],
    ['2025-02-30', 'day'],
    ['2023-02-29', 'day'],
    ['2025-04-31', 'day'],
    ['2025-03-01', 'instant'],
    ['2025-03-01T25:00:00Z', 'instant'],
  ] as const)('rejects %s as %s', (value, precision) => {
    const result = expandPrecision(value, precision);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('outcome contract completeness', () => {
  const flavour = { outcomeContractRequired: true };
  const complete = { preconditions: 'a', expectedObservation: 'b', failureCondition: 'c' };

  it('flags a legacy outcome revision and proposes a class B completion', () => {
    const result = outcomeCompleteness(flavour, { preconditions: 'a' });
    expect(result.flags).toEqual([NO_FAILURE_CONDITION_FLAG]);
    expect(result.completionProposal).toEqual({
      riskClass: 'B',
      missing: ['expectedObservation', 'failureCondition'],
    });
  });

  it('treats blank contract fields as missing', () => {
    const result = outcomeCompleteness(flavour, { ...complete, failureCondition: '  ' });
    expect(result.completionProposal?.missing).toEqual(['failureCondition']);
  });

  it('raises nothing for a complete contract or a flavour without one', () => {
    expect(outcomeCompleteness(flavour, complete)).toEqual({ flags: [], completionProposal: null });
    expect(outcomeCompleteness({ outcomeContractRequired: false }, {})).toEqual({
      flags: [],
      completionProposal: null,
    });
  });

  it('rejects a new revision with a missing field and lets a legacy revision through', () => {
    const rejected = validateOutcomeContract(flavour, { preconditions: 'a' }, true);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('validation_failed');
    }
    expect(validateOutcomeContract(flavour, { preconditions: 'a' }, false).ok).toBe(true);
    expect(validateOutcomeContract(flavour, complete, true).ok).toBe(true);
  });
});
