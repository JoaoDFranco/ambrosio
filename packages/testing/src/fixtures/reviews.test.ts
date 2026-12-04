// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { PrSnapshot, validate } from '@ambrosio/schemas';

import {
  conflictingPr,
  maliciousColleaguePr,
  mergedColleaguePr,
  prDependencyCycle,
  prWithBodyMarkers,
  prWithBodyMarkersFixture,
  revertedColleaguePr,
  stackedPrPair,
  stackedPrTop,
} from './reviews';

describe('review and PR fixtures', () => {
  it('exports stacked, marked and conflicting PR snapshots that validate', () => {
    expect(validate(PrSnapshot, stackedPrTop).ok).toBe(true);
    expect(validate(PrSnapshot, prWithBodyMarkers).ok).toBe(true);
    expect(validate(PrSnapshot, conflictingPr).ok).toBe(true);
    expect(stackedPrPair.top.baseRef).toBe(stackedPrPair.base.headRef);
  });

  it('models dependency cycles, body markers and colleague PR isolation setups', () => {
    expect(prDependencyCycle).toHaveLength(2);
    expect(prWithBodyMarkersFixture.body).toContain('Depends-On: acme/platform#45');
    expect(prWithBodyMarkersFixture.body).toContain('Deploy-After: acme/platform#46 prod');
    expect(maliciousColleaguePr.changedFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining(['.cursor/hooks.json', '.rubocop.yml']),
    );
    expect(
      maliciousColleaguePr.changedFiles.find((file) => file.path === '.rubocop.yml')?.content,
    ).toContain('require:');
    expect(mergedColleaguePr.state).toBe('MERGED');
    expect(mergedColleaguePr.revertedBy).toBeNull();
    expect(revertedColleaguePr.revertedBy?.number).toBe(702);
  });
});
