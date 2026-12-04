// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  FINDING_STATUSES,
  HUMAN_VERDICTS,
  REVIEW_DIMENSIONS,
  ReviewFinding,
} from './review-finding';

const headSha = 'a'.repeat(40);
const fingerprint = `sha256:${'c'.repeat(64)}`;

const exampleFinding = {
  fingerprint,
  round: 1,
  headSha,
  policyVersion: 'acme-rubrics@2.1.0',
  dimension: 'behaviour-preservation',
  severity: 'important',
  class: 'pre-flag-population-included',
  location: { path: 'src/metrics/open-rate.ts', startLine: 120, endLine: 134 },
  claim:
    'Events without pixelInjectionOutcome are counted as Omit, which changes the open rate of legacy campaigns.',
  scenario:
    'A campaign sent before enablement: no send has the field, and the new code excludes them all from the trackable population.',
  references: [
    { kind: 'ku', ref: 'acme/analytics/email/missing-pixel-outcome-uses-legacy-open-rate@r3' },
  ],
  verifier: { votes: 3, agree: 3, checkedBy: ['reading', 'unit-test'] },
  status: 'open',
  humanVerdict: null,
};

describe('review-finding', () => {
  it('accepts the example finding with optional verifier while open', () => {
    expect(Value.Check(ReviewFinding, exampleFinding)).toBe(true);
  });

  it('rejects missing headSha, missing policyVersion, severity blocker, and unknown dimension', () => {
    expect(Value.Check(ReviewFinding, { ...exampleFinding, headSha: undefined })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...exampleFinding, policyVersion: '' })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...exampleFinding, severity: 'blocker' })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...exampleFinding, dimension: 'unknown-dimension' })).toBe(
      false,
    );
  });

  it('allows open without verifier and requires verifier for verified and dropped', () => {
    const withoutVerifier = { ...exampleFinding };
    delete (withoutVerifier as { verifier?: unknown }).verifier;
    expect(Value.Check(ReviewFinding, withoutVerifier)).toBe(true);

    expect(
      Value.Check(ReviewFinding, {
        ...exampleFinding,
        status: 'verified',
        verifier: exampleFinding.verifier,
      }),
    ).toBe(true);
    expect(
      Value.Check(ReviewFinding, {
        ...withoutVerifier,
        status: 'verified',
      }),
    ).toBe(false);

    expect(
      Value.Check(ReviewFinding, {
        ...withoutVerifier,
        status: 'dropped',
      }),
    ).toBe(false);
  });

  it('exports closed value lists for downstream reuse', () => {
    expect(REVIEW_DIMENSIONS).toHaveLength(14);
    expect(FINDING_STATUSES).toContain('stale');
    expect(HUMAN_VERDICTS).toContain('handled_in_stack');
  });
});
