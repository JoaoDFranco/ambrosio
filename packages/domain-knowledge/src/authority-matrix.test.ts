// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  AUTHORITY_WEIGHTS,
  CLAIM_TYPES,
  SYNTHETIC_AUTHORITY_WEIGHT,
  UNLISTED_AUTHORITY_WEIGHT,
  authorityClassForSourceKind,
  authorityWeight,
  claimTypeForFlavour,
  type AuthorityKey,
  type ClaimType,
} from './authority-matrix';

const TABLE: readonly (readonly [ClaimType, AuthorityKey, number])[] = [
  ['code-behaviour', 'code', 1.0],
  ['code-behaviour', 'test', 0.9],
  ['code-behaviour', 'pr', 0.6],
  ['code-behaviour', 'document', 0.5],
  ['code-behaviour', 'meeting', 0.4],
  ['code-behaviour', 'chat', 0.3],
  ['config-data-contract', 'schema', 1.0],
  ['config-data-contract', 'code', 1.0],
  ['config-data-contract', 'test', 0.9],
  ['config-data-contract', 'pr', 0.6],
  ['config-data-contract', 'document', 0.5],
  ['config-data-contract', 'chat', 0.3],
  ['decision', 'decision-record', 1.0],
  ['decision', 'owner-confirmed-meeting', 0.6],
  ['decision', 'pr', 0.6],
  ['decision', 'ticket', 0.6],
  ['decision', 'chat', 0.3],
  ['process-policy', 'owning-document', 1.0],
  ['process-policy', 'document', 0.5],
  ['process-policy', 'ticket', 0.4],
  ['process-policy', 'chat', 0.3],
  ['product-intent', 'pm-document', 1.0],
  ['product-intent', 'meeting', 0.6],
  ['product-intent', 'ticket', 0.5],
  ['product-intent', 'chat', 0.3],
];

describe('authority matrix', () => {
  it('has seven claim types', () => {
    expect(CLAIM_TYPES).toHaveLength(7);
  });

  for (const [claimType, key, weight] of TABLE) {
    it(`weighs ${key} at ${weight} for ${claimType}`, () => {
      expect(AUTHORITY_WEIGHTS[claimType][key]).toBe(weight);
    });
  }

  it('applies qualifiers for owner-confirmed meetings and owning documents', () => {
    expect(authorityWeight('decision', 'meeting', 'owner-confirmed-meeting')).toBe(0.6);
    expect(authorityWeight('process-policy', 'document', 'owning-document')).toBe(1.0);
    expect(authorityWeight('product-intent', 'document', 'pm-document')).toBe(1.0);
  });

  it('weighs synthetic evidence at 0.2 for every claim type', () => {
    expect(SYNTHETIC_AUTHORITY_WEIGHT).toBe(0.2);
    for (const claimType of CLAIM_TYPES) {
      if (claimType === 'opinion') {
        continue;
      }
      expect(authorityWeight(claimType, 'synthetic')).toBe(0.2);
    }
  });

  it('leaves opinions unweighted', () => {
    expect(authorityWeight('opinion', 'code')).toBeNull();
  });

  it('uses the floor for unlisted pairs', () => {
    expect(UNLISTED_AUTHORITY_WEIGHT).toBe(0.3);
    expect(authorityWeight('code-behaviour', 'ticket')).toBe(0.3);
    expect(authorityWeight('decision', 'meeting')).toBe(0.3);
  });
});

describe('claim type for flavour', () => {
  const expected: Record<string, ClaimType> = {
    'system-component': 'code-behaviour',
    'data-flow': 'code-behaviour',
    dependency: 'code-behaviour',
    'code-guide': 'code-behaviour',
    'code-map': 'code-behaviour',
    'how-to': 'code-behaviour',
    runbook: 'code-behaviour',
    pitfall: 'code-behaviour',
    'feature-flag': 'config-data-contract',
    'metric-definition': 'config-data-contract',
    'data-asset': 'config-data-contract',
    'query-example': 'config-data-contract',
    decision: 'decision',
    'policy-rule': 'process-policy',
    'product-behaviour': 'product-intent',
    'business-rule': 'product-intent',
    concept: 'product-intent',
    brainlift: 'opinion',
    'point-of-view': 'opinion',
    insight: 'opinion',
    episodic: 'product-intent',
    meta: 'product-intent',
    'something-new': 'product-intent',
  };
  for (const [flavour, claimType] of Object.entries(expected)) {
    it(`maps ${flavour} to ${claimType}`, () => {
      expect(claimTypeForFlavour(flavour)).toBe(claimType);
    });
  }

  it('maps synthetic episodic and meta sources to the synthetic claim type', () => {
    expect(claimTypeForFlavour('episodic', true)).toBe('synthetic');
    expect(claimTypeForFlavour('meta', true)).toBe('synthetic');
    expect(claimTypeForFlavour('scope-description', true, 'meta')).toBe('synthetic');
    expect(claimTypeForFlavour('decision', true)).toBe('decision');
  });
});

describe('authority class for source kind', () => {
  it('maps machine-produced content to synthetic', () => {
    expect(authorityClassForSourceKind('code', 'machine')).toBe('synthetic');
  });

  const cases: readonly (readonly [string, string])[] = [
    ['code', 'code'],
    ['test', 'test'],
    ['src/billing.test.ts', 'test'],
    ['migration', 'schema'],
    ['db/migrations/V1__init.sql', 'schema'],
    ['pr', 'pr'],
    ['ticket', 'ticket'],
    ['adr', 'decision-record'],
    ['decision-log', 'decision-record'],
    ['meeting-note', 'meeting'],
    ['transcript', 'meeting'],
    ['chat', 'chat'],
    ['run-record', 'run'],
    ['packages/billing.ts', 'code'],
    ['docs/readme.md', 'document'],
    ['wiki-page', 'document'],
  ];
  for (const [kind, expectedClass] of cases) {
    it(`maps ${kind} to ${expectedClass}`, () => {
      expect(authorityClassForSourceKind(kind, 'human')).toBe(expectedClass);
    });
  }
});
