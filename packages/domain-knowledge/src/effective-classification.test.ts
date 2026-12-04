// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { canServe, effectiveClassification } from './effective-classification';

describe('effectiveClassification', () => {
  it('returns the unit level without evidence', () => {
    expect(effectiveClassification('internal', [])).toBe('internal');
  });

  it('raises the level to the most restrictive live evidence', () => {
    expect(
      effectiveClassification('internal', [
        { classification: 'public', withdrawn: false },
        { classification: 'restricted', withdrawn: false },
        { classification: 'confidential', withdrawn: false },
      ]),
    ).toBe('restricted');
  });

  it('ignores withdrawn evidence', () => {
    expect(
      effectiveClassification('internal', [{ classification: 'restricted', withdrawn: true }]),
    ).toBe('internal');
  });

  it('never lowers the unit level', () => {
    expect(
      effectiveClassification('confidential', [{ classification: 'public', withdrawn: false }]),
    ).toBe('confidential');
  });
});

describe('canServe', () => {
  it('serves at or below the ceiling only', () => {
    expect(canServe('internal', 'internal')).toBe(true);
    expect(canServe('public', 'confidential')).toBe(true);
    expect(canServe('restricted', 'confidential')).toBe(false);
  });
});
