// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  CLASSIFICATION_LOOSENED_FLAG,
  SCOPE_BROADENED_FLAG,
  checkScopeBroadening,
  type ScopeBroadeningInput,
  type ScopeSet,
} from './scope-broadening-guard';

const scope = (overrides: Partial<ScopeSet> = {}): ScopeSet => ({
  entities: ['billing'],
  paths: ['src/a.ts'],
  environments: ['prod'],
  versions: ['1.0'],
  ...overrides,
});

const input = (overrides: Partial<ScopeBroadeningInput> = {}): ScopeBroadeningInput => ({
  proposalScopes: scope(),
  evidenceScopes: [scope()],
  text: 'Billing retries payments.',
  evidenceCoversAll: false,
  classification: 'internal',
  evidenceClassifications: ['internal'],
  ...overrides,
});

describe('checkScopeBroadening', () => {
  it('passes a proposal within its evidence', () => {
    expect(checkScopeBroadening(input())).toEqual({ flags: [], forceIndividualReview: false });
  });

  it('flags a universal word without full coverage, whole words only', () => {
    expect(checkScopeBroadening(input({ text: 'Always retry.' })).flags).toEqual([
      SCOPE_BROADENED_FLAG,
    ]);
    expect(checkScopeBroadening(input({ text: 'Never retry' })).forceIndividualReview).toBe(true);
    expect(checkScopeBroadening(input({ text: 'The overall allowance.' })).flags).toEqual([]);
    expect(
      checkScopeBroadening(input({ text: 'Always retry.', evidenceCoversAll: true })).flags,
    ).toEqual([]);
  });

  it('flags a proposal path outside the evidence union', () => {
    const result = checkScopeBroadening(
      input({ proposalScopes: scope({ paths: ['src/a.ts', 'src/b.ts'] }) }),
    );
    expect(result.flags).toEqual([SCOPE_BROADENED_FLAG]);
  });

  it('accepts a scope covered by the union of several evidence items', () => {
    const result = checkScopeBroadening(
      input({
        proposalScopes: scope({ environments: ['prod', 'staging'] }),
        evidenceScopes: [scope(), scope({ environments: ['staging'] })],
      }),
    );
    expect(result.flags).toEqual([]);
  });

  it('flags a classification looser than the evidence', () => {
    const result = checkScopeBroadening(
      input({ classification: 'public', evidenceClassifications: ['confidential'] }),
    );
    expect(result.flags).toEqual([CLASSIFICATION_LOOSENED_FLAG]);
    expect(result.forceIndividualReview).toBe(true);
  });
});
