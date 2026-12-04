// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { needsRegeneration, summaryId, verifySummary } from './extractive-summary-verifier';

const children = {
  c1: { text: 'The retry limit is 5 and the timeout is 30%.', key: 'acme/rules/retry' },
  c2: { text: 'Cache size is 15 entries.', key: 'acme/rules/cache' },
};

describe('verifySummary', () => {
  it('accepts ISO dates, dotted versions and ranges copied verbatim from the child', () => {
    const dated = {
      d1: {
        text: 'Frozen on 2024-03-15 for release 1.2.3 with 10-20 retries and 1,500 calls.',
        key: 'acme/rules/freeze',
      },
    };
    const result = verifySummary(
      {
        sentences: [
          {
            text: 'Freeze on 2024-03-15 ships 1.2.3 with 10-20 retries and 1,500 calls.',
            citedUnitIds: ['d1'],
          },
        ],
      },
      dated,
    );
    expect(result.ok).toBe(true);
  });

  it('blocks a date that differs from the child in one component', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Freeze on 2024-03-16.', citedUnitIds: ['d1'] }] },
      { d1: { text: 'Frozen on 2024-03-15.', key: 'acme/rules/freeze' } },
    );
    expect(result.ok).toBe(false);
  });

  it('accepts sentences whose numbers and keys appear in cited children', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Retries stop at 5 per acme/rules/retry.', citedUnitIds: ['c1'] }] },
      children,
    );
    expect(result.ok).toBe(true);
  });

  it('blocks a hallucinated number and names the sentence and token', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Retries stop at 7.', citedUnitIds: ['c1'] }] },
      children,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details).toMatchObject({ sentence: 0, token: '7' });
    }
  });

  it('blocks a version digit run when the child carries a different version', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Use v4 here.', citedUnitIds: ['v'] }] },
      { v: { text: 'Ship v3 today.', key: 'acme/release' } },
    );
    expect(result.ok).toBe(false);
  });

  it('accepts unit suffixes when they appear verbatim in the cited child', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Latency stays at 200ms.', citedUnitIds: ['m'] }] },
      { m: { text: 'Target 200ms p99.', key: 'acme/slo' } },
    );
    expect(result.ok).toBe(true);
  });

  it('does not treat a number inside a longer number as present', () => {
    const result = verifySummary(
      { sentences: [{ text: 'Cache holds 5 entries.', citedUnitIds: ['c2'] }] },
      children,
    );
    expect(result.ok).toBe(false);
  });

  it('blocks a unit key that no cited child carries', () => {
    const result = verifySummary(
      { sentences: [{ text: 'See acme/rules/cache.', citedUnitIds: ['c1'] }] },
      children,
    );
    expect(result.ok).toBe(false);
  });

  it('blocks a sentence without citations or with an unknown child', () => {
    expect(verifySummary({ sentences: [{ text: 'Plain.', citedUnitIds: [] }] }, children).ok).toBe(
      false,
    );
    expect(
      verifySummary({ sentences: [{ text: 'Plain.', citedUnitIds: ['zz'] }] }, children).ok,
    ).toBe(false);
  });
});

describe('summaryId', () => {
  it('is the same for unchanged child revisions in any order and differs when one changes', () => {
    const id = summaryId('acme', ['u1@2', 'u2@1']);
    expect(summaryId('acme', ['u2@1', 'u1@2'])).toBe(id);
    expect(needsRegeneration(id, 'acme', ['u2@1', 'u1@2'])).toBe(false);
    expect(needsRegeneration(id, 'acme', ['u1@3', 'u2@1'])).toBe(true);
  });
});
