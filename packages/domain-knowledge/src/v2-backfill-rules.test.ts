// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  backfillEffectiveClassification,
  fallbackAuthorityClass,
  fallbackOriginKey,
} from './v2-backfill-rules';

describe('v2-backfill-rules', () => {
  it('fills a missing origin key from the content hash', () => {
    expect(fallbackOriginKey('abcd1234')).toBe('src:abcd1234');
  });

  it('delegates authority class to the shared source-kind transform', () => {
    expect(fallbackAuthorityClass('document', 'machine')).toBe('synthetic');
    expect(fallbackAuthorityClass('packages/billing.ts', 'human')).toBe('code');
  });

  it('computes effective classification as the most restrictive label', () => {
    expect(
      backfillEffectiveClassification({
        unitClassification: 'public',
        evidenceClassifications: ['internal', 'confidential'],
      }),
    ).toBe('confidential');
  });
});