// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isOk } from '@ambrosio/kernel';
import type { ReviewFinding } from '@ambrosio/schemas';

import { renderReviewReportMarkdown } from './review-report';

const headSha = 'a'.repeat(40);
const staleSha = 'b'.repeat(40);
const fingerprint = `sha256:${'c'.repeat(64)}`;

function makeFinding(
  overrides: Partial<ReviewFinding> & Pick<ReviewFinding, 'severity' | 'headSha'>,
): ReviewFinding {
  const base: ReviewFinding = {
    fingerprint,
    round: 1,
    headSha: overrides.headSha,
    policyVersion: 'rubrics@1.0.0',
    dimension: 'correctness',
    severity: overrides.severity,
    class: 'example',
    location: { path: 'src/a.ts', startLine: 1, endLine: 3 },
    claim: 'Claim text',
    scenario: 'Scenario text',
    references: [{ kind: 'ku', ref: 'topic/example@r1' }],
    humanVerdict: null,
    status: 'open',
  };
  return { ...base, ...overrides } as ReviewFinding;
}

describe('renderReviewReportMarkdown', () => {
  it('groups findings Important, Nit and Pre-existing in that order with header metadata', () => {
    const findings: ReviewFinding[] = [
      makeFinding({ severity: 'nit', headSha }),
      makeFinding({ severity: 'important', headSha }),
      makeFinding({ severity: 'pre_existing', headSha }),
    ];
    const result = renderReviewReportMarkdown({
      repo: 'org/repo',
      prNumber: 12,
      headSha,
      policyVersion: 'rubrics@1.0.0',
      findings,
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('head SHA:');
    expect(result.value).toContain('policy version: rubrics@1.0.0');
    const important = result.value.indexOf('## Important');
    const nit = result.value.indexOf('## Nit');
    const preExisting = result.value.indexOf('## Pre-existing');
    expect(important).toBeLessThan(nit);
    expect(nit).toBeLessThan(preExisting);
  });

  it('lists findings bound to an earlier head SHA only under the stale heading', () => {
    const result = renderReviewReportMarkdown({
      repo: 'org/repo',
      prNumber: 12,
      headSha,
      policyVersion: 'rubrics@1.0.0',
      findings: [
        makeFinding({ severity: 'important', headSha }),
        makeFinding({ severity: 'nit', headSha: staleSha }),
      ],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const staleStart = result.value.indexOf('## Stale (earlier commit)');
    const importantStart = result.value.indexOf('## Important');
    expect(staleStart).toBeGreaterThan(importantStart);
    const staleSection = result.value.slice(staleStart);
    expect(staleSection).toContain(staleSha);
    const currentImportant = result.value.slice(importantStart, staleStart);
    expect(currentImportant).not.toContain(staleSha);
  });

  it('never states an approve or request-changes merge verdict', () => {
    const result = renderReviewReportMarkdown({
      repo: 'org/repo',
      prNumber: 12,
      headSha,
      policyVersion: 'rubrics@1.0.0',
      findings: [makeFinding({ severity: 'important', headSha })],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const lower = result.value.toLowerCase();
    expect(lower).not.toContain('approved');
    expect(lower).not.toContain('request changes');
    expect(lower).not.toContain('request-changes');
    expect(lower).not.toContain('merge blocked');
  });
});
