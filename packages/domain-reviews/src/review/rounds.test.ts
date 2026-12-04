// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { Finding } from './finding';
import {
  REVIEW_ROUND_CAP,
  groupByBugClass,
  isVerdictCurrent,
  markStaleOnNewCommit,
  markStaleOnPolicyChange,
  planFollowUpRound,
  startRound,
  verdictFromRound,
} from './rounds';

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

describe('verdict staleness', () => {
  it('treats verdicts as stale after a new commit', () => {
    const oldSha = 'a'.repeat(40);
    const newSha = 'b'.repeat(40);
    const findings = [
      sampleFinding({ headSha: oldSha, status: 'verified' }),
      sampleFinding({
        headSha: newSha,
        status: 'verified',
        fingerprint: 'sha256:' + '9'.repeat(64),
      }),
    ];
    const updated = markStaleOnNewCommit(findings, newSha);
    expect(updated[0]?.status).toBe('stale');
    expect(updated[1]?.status).toBe('verified');

    const verdict = verdictFromRound({
      round: 1,
      headSha: oldSha,
      policyVersion: 'policy@1',
      roundCap: REVIEW_ROUND_CAP,
    });
    expect(isVerdictCurrent(verdict, newSha, 'policy@1')).toBe(false);
    expect(isVerdictCurrent(verdict, oldSha, 'policy@1')).toBe(true);
  });

  it('treats verdicts as stale when the policy version changes', () => {
    const headSha = 'c'.repeat(40);
    const findings = [sampleFinding({ headSha, policyVersion: 'policy@1', status: 'open' })];
    const updated = markStaleOnPolicyChange(findings, 'policy@2');
    expect(updated[0]?.status).toBe('stale');

    const verdict = verdictFromRound({
      round: 1,
      headSha,
      policyVersion: 'policy@1',
      roundCap: REVIEW_ROUND_CAP,
    });
    expect(isVerdictCurrent(verdict, headSha, 'policy@2')).toBe(false);
    expect(isVerdictCurrent(verdict, headSha, 'policy@1')).toBe(true);
  });
});

describe('startRound', () => {
  it('refuses a fourth round with reconsider_approach', () => {
    const prior = [
      { round: 1, headSha: 'a'.repeat(40), policyVersion: 'p@1', roundCap: REVIEW_ROUND_CAP },
      { round: 2, headSha: 'b'.repeat(40), policyVersion: 'p@1', roundCap: REVIEW_ROUND_CAP },
      { round: 3, headSha: 'c'.repeat(40), policyVersion: 'p@1', roundCap: REVIEW_ROUND_CAP },
    ];
    const result = startRound(prior, 'd'.repeat(40), 'p@1', REVIEW_ROUND_CAP);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('budget_exceeded');
      expect(result.error.details?.['recommendation']).toBe('reconsider_approach');
    }
  });
});

describe('planFollowUpRound', () => {
  it('never repeats posted fingerprints and groups findings by class', () => {
    const previous = {
      round: 1,
      headSha: 'a'.repeat(40),
      policyVersion: 'p@1',
      roundCap: REVIEW_ROUND_CAP,
    };
    const newHead = 'b'.repeat(40);
    const posted = new Set<string>(['sha256:' + '1'.repeat(64)]);
    const findings = [
      sampleFinding({
        headSha: newHead,
        fingerprint: 'sha256:' + '1'.repeat(64),
        class: 'dup-class',
      }),
      sampleFinding({
        headSha: newHead,
        fingerprint: 'sha256:' + '2'.repeat(64),
        class: 'dup-class',
      }),
      sampleFinding({
        headSha: newHead,
        fingerprint: 'sha256:' + '3'.repeat(64),
        class: 'other-class',
      }),
    ];
    const plan = planFollowUpRound(previous, newHead, findings, posted);
    expect(plan.diffRange).toEqual({ from: previous.headSha, to: newHead });
    expect(plan.findings.map((f) => f.fingerprint)).toEqual([
      'sha256:' + '2'.repeat(64),
      'sha256:' + '3'.repeat(64),
    ]);
    expect(groupByBugClass(plan.findings)['dup-class']).toHaveLength(1);
  });
});
