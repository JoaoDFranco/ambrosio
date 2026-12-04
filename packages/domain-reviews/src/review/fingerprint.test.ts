// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { computeFingerprint, dedupeByFingerprint, normaliseReviewPath } from './fingerprint';
import type { Finding } from './finding';

function findingWith(
  overrides: Partial<Finding> & Pick<Finding, 'fingerprint' | 'severity'>,
): Finding {
  return {
    round: 1,
    headSha: 'c'.repeat(40),
    policyVersion: 'acme-rubrics@2.1.0',
    dimension: 'correctness',
    class: 'bug',
    location: { path: 'src/x.ts', startLine: 1, endLine: 2 },
    claim: 'claim',
    scenario: 'scenario',
    references: [],
    status: 'verified',
    humanVerdict: null,
    verifier: { votes: 2, agree: 2, checkedBy: ['reading'] },
    ...overrides,
  };
}

describe('computeFingerprint', () => {
  it('depends only on dimension, normalised path and class', () => {
    const base = computeFingerprint({
      dimension: 'correctness',
      path: './src/a.ts',
      class: 'logic',
    });
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      computeFingerprint({
        dimension: 'correctness',
        path: 'src/a.ts',
        class: 'logic',
      }),
    ).toBe(base);
    expect(normaliseReviewPath('.\\src\\a.ts')).toBe('src/a.ts');

    const differentLine = computeFingerprint({
      dimension: 'correctness',
      path: 'src/other.ts',
      class: 'logic',
    });
    expect(differentLine).not.toBe(base);
  });

  it('ignores line numbers, round, head SHA and claim when hashing separately', () => {
    const fingerprint = computeFingerprint({
      dimension: 'tests-fidelity',
      path: 'pkg/file.test.ts',
      class: 'missing-boundary',
    });
    const a = findingWith({
      fingerprint,
      severity: 'important',
      round: 1,
      headSha: 'a'.repeat(40),
      claim: 'first claim',
      location: { path: 'pkg/file.test.ts', startLine: 1, endLine: 1 },
    });
    const b = findingWith({
      fingerprint,
      severity: 'nit',
      round: 9,
      headSha: 'b'.repeat(40),
      claim: 'other claim',
      location: { path: 'pkg/file.test.ts', startLine: 99, endLine: 100 },
    });
    expect(
      computeFingerprint({
        dimension: a.dimension,
        path: a.location.path,
        class: a.class,
      }),
    ).toBe(
      computeFingerprint({
        dimension: b.dimension,
        path: b.location.path,
        class: b.class,
      }),
    );
  });
});

describe('dedupeByFingerprint', () => {
  it('keeps the highest-severity finding per fingerprint', () => {
    const fingerprint = computeFingerprint({
      dimension: 'security-privacy',
      path: 'src/auth.ts',
      class: 'secret-leak',
    });
    const nit = findingWith({
      fingerprint,
      severity: 'nit',
      verifier: { votes: 3, agree: 3, checkedBy: ['a'] },
    });
    const important = findingWith({
      fingerprint,
      severity: 'important',
      verifier: { votes: 2, agree: 2, checkedBy: ['b'] },
    });
    const deduped = dedupeByFingerprint([nit, important]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.severity).toBe('important');
  });
});
