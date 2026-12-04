// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { KnowledgeUnit, validate } from '@ambrosio/schemas';

import {
  knowledgeFixtures,
  knowledgeUnitContradictedClaim,
  knowledgeUnitDok1Human,
  knowledgeUnitDok2Machine,
  knowledgeUnitRestricted,
  knowledgeUnitStale,
} from './knowledge';
import { FAKE_CLOCK_START } from '../clock';

describe('knowledge unit fixtures', () => {
  it('exports DOK1–DOK4 units that validate as knowledge units', () => {
    for (const unit of knowledgeFixtures) {
      expect(validate(KnowledgeUnit, unit).ok).toBe(true);
    }
    expect(knowledgeUnitDok1Human.dok).toBe(1);
    expect(knowledgeUnitDok1Human.tracks.human).not.toBeNull();
  });

  it('covers restricted, stale and contradicted claim edge cases', () => {
    expect(knowledgeUnitRestricted.classification).toBe('restricted');
    expect(knowledgeUnitStale.status).toBe('accepted');
    expect(knowledgeUnitStale.halfLife).toBe('short');
    expect(knowledgeUnitStale.validity.lastVerifiedAt).toBe('2025-06-01');
    expect(Date.parse(FAKE_CLOCK_START)).toBeGreaterThan(
      Date.parse(`${knowledgeUnitStale.validity.lastVerifiedAt}T00:00:00.000Z`),
    );
    expect(knowledgeUnitDok2Machine.status).toBe('proposed');
    expect(
      knowledgeUnitContradictedClaim.evidence.some((entry) => entry.stance === 'contradicts'),
    ).toBe(true);
  });
});
