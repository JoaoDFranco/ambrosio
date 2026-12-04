// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  CLASSIFICATION_ORDER,
  compareClassification,
  escalateForScan,
  isAtMost,
  maxClassification,
  parseClassificationOrRestricted,
  canEnterPrompt,
} from './classification';

describe('classification lattice', () => {
  it('orders public < internal < confidential < restricted and maxClassification picks restricted', () => {
    expect(compareClassification('public', 'internal')).toBeLessThan(0);
    expect(compareClassification('internal', 'confidential')).toBeLessThan(0);
    expect(compareClassification('confidential', 'restricted')).toBeLessThan(0);
    expect(maxClassification(['public', 'internal', 'confidential'])).toBe('confidential');
    expect(maxClassification(['public', 'restricted', 'internal'])).toBe('restricted');
    expect(maxClassification([])).toBe('public');
    expect(isAtMost('internal', 'confidential')).toBe(true);
    expect(isAtMost('restricted', 'internal')).toBe(false);
    expect(CLASSIFICATION_ORDER).toEqual(['public', 'internal', 'confidential', 'restricted']);
  });
});

describe('prompt and parse fail-closed', () => {
  it('unknown classification parses as restricted and restricted cannot enter a prompt', () => {
    expect(parseClassificationOrRestricted(undefined)).toBe('restricted');
    expect(parseClassificationOrRestricted('bogus')).toBe('restricted');
    expect(canEnterPrompt('restricted')).toBe(false);
    expect(canEnterPrompt('confidential')).toBe(true);
    expect(canEnterPrompt('public')).toBe(true);
  });
});

describe('escalateForScan', () => {
  it('returns restricted when PII or credentials were found', () => {
    expect(escalateForScan('public', { secrets: 1, pii: 0, customerIds: 0 })).toBe('restricted');
    expect(escalateForScan('internal', { secrets: 0, pii: 1, customerIds: 0 })).toBe('restricted');
    expect(escalateForScan('confidential', { secrets: 0, pii: 0, customerIds: 2 })).toBe(
      'restricted',
    );
    expect(escalateForScan('confidential', { secrets: 0, pii: 0, customerIds: 0 })).toBe(
      'confidential',
    );
  });
});
