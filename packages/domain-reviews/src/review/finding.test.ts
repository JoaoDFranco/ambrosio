// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  FINDING_STATUSES,
  HUMAN_VERDICTS,
  applyVerifierVotes,
  bucketFindings,
  type Finding,
} from './finding';

function sampleFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    fingerprint: 'sha256:' + 'a'.repeat(64),
    round: 1,
    headSha: 'b'.repeat(40),
    policyVersion: 'acme-rubrics@2.1.0',
    dimension: 'correctness',
    severity: 'important',
    class: 'logic-error',
    location: { path: 'src/a.ts', startLine: 10, endLine: 12 },
    claim: 'Division by zero when count is zero',
    scenario: 'Call with count=0 throws before guard runs',
    references: [],
    status: 'verified',
    humanVerdict: null,
    verifier: { votes: 3, agree: 3, checkedBy: ['reading'] },
    ...overrides,
  };
}

describe('applyVerifierVotes', () => {
  it('drops findings without verifier majority', () => {
    const candidate = sampleFinding({ status: 'open', verifier: undefined });
    const result = applyVerifierVotes(candidate, { votes: 3, agree: 1, checkedBy: ['reading'] });
    expect(result.ok).toBe(false);
  });

  it('drops style-only findings unless the rubric requires them', () => {
    const candidate = sampleFinding({
      dimension: 'conventions-taste',
      class: 'style-var-instead-of-const',
      scenario: 'n/a',
    });
    const dropped = applyVerifierVotes(candidate, {
      votes: 3,
      agree: 3,
      checkedBy: ['reading'],
    });
    expect(dropped.ok).toBe(false);

    const kept = applyVerifierVotes(
      candidate,
      { votes: 3, agree: 3, checkedBy: ['reading'] },
      { rubricRequiresStyle: true },
    );
    expect(kept.ok).toBe(true);
  });

  it('rejects correctness findings without a concrete scenario', () => {
    const candidate = sampleFinding({ scenario: '   ' });
    const result = applyVerifierVotes(candidate, {
      votes: 3,
      agree: 3,
      checkedBy: ['reading'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('bucketFindings', () => {
  it('places findings into buckets in deterministic severity, path and line order', () => {
    const findings = [
      sampleFinding({
        severity: 'nit',
        location: { path: 'z.ts', startLine: 1, endLine: 1 },
        fingerprint: 'sha256:' + '1'.repeat(64),
      }),
      sampleFinding({
        severity: 'important',
        location: { path: 'a.ts', startLine: 5, endLine: 6 },
        fingerprint: 'sha256:' + '2'.repeat(64),
      }),
      sampleFinding({
        severity: 'pre_existing',
        location: { path: 'm.ts', startLine: 2, endLine: 2 },
        fingerprint: 'sha256:' + '3'.repeat(64),
      }),
      sampleFinding({
        severity: 'important',
        location: { path: 'a.ts', startLine: 1, endLine: 1 },
        fingerprint: 'sha256:' + '4'.repeat(64),
      }),
    ];
    const buckets = bucketFindings(findings);
    expect(buckets.Important.map((f) => f.location.startLine)).toEqual([1, 5]);
    expect(buckets.Nit).toHaveLength(1);
    expect(buckets['Pre-existing']).toHaveLength(1);
  });
});

describe('review outcome vocabulary', () => {
  it('does not expose merge or GitHub review decision strings in status constants', () => {
    const forbidden = ['APPROVE', 'REQUEST_CHANGES', 'MERGE'];
    for (const value of FINDING_STATUSES) {
      for (const token of forbidden) {
        expect(value.toUpperCase()).not.toContain(token);
      }
    }
    for (const value of HUMAN_VERDICTS) {
      for (const token of forbidden) {
        expect(value.toUpperCase()).not.toContain(token);
      }
    }
  });
});
