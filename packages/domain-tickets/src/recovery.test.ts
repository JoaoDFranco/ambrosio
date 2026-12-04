// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  assessRecovery,
  findRecoveryCandidates,
  RECOVERY_WINDOW_MINUTES,
  validateRecoveryDecision,
  type RecoveryAssessment,
} from './recovery';

const context = {
  provider: 'local_md',
  projectKey: 'PROJ',
  reporterAccountId: 'user-1',
  summary: 'Ship   the feature',
};

describe('findRecoveryCandidates', () => {
  it('matches by project, reporter and summary within the recovery window', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const createdAt = new Date(now.getTime() - 30 * 60 * 1000);

    const candidates = findRecoveryCandidates(
      context,
      [
        {
          provider: 'local_md',
          issueKey: 'PROJ-1',
          projectKey: 'PROJ',
          reporterAccountId: 'user-1',
          summary: 'Ship the feature',
          createdAt,
        },
      ],
      now,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.issueKey).toBe('PROJ-1');
  });

  it('excludes issues created outside the recovery window', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const createdAt = new Date(now.getTime() - (RECOVERY_WINDOW_MINUTES + 1) * 60 * 1000);

    const candidates = findRecoveryCandidates(
      context,
      [
        {
          provider: 'local_md',
          issueKey: 'PROJ-1',
          projectKey: 'PROJ',
          reporterAccountId: 'user-1',
          summary: 'Ship the feature',
          createdAt,
        },
      ],
      now,
    );

    expect(candidates).toHaveLength(0);
  });

  it('excludes issues from another reporter', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const candidates = findRecoveryCandidates(
      context,
      [
        {
          provider: 'local_md',
          issueKey: 'PROJ-1',
          projectKey: 'PROJ',
          reporterAccountId: 'user-2',
          summary: 'Ship the feature',
          createdAt: now,
        },
      ],
      now,
    );

    expect(candidates).toHaveLength(0);
  });
});

const inFlightCreate = { stepId: 'draft-1:create', step: 'create', state: 'in_flight' } as const;

const now = new Date('2026-01-01T12:00:00.000Z');

const matchingIssue = {
  provider: 'local_md',
  issueKey: 'PROJ-1',
  projectKey: 'PROJ',
  reporterAccountId: 'user-1',
  summary: 'Ship the feature',
  createdAt: now,
};

function assessed(searched: readonly (typeof matchingIssue)[]): RecoveryAssessment {
  const result = assessRecovery(inFlightCreate, context, searched, now);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('assessRecovery', () => {
  it('offers both a match confirmation and an absent-then-retry confirmation when candidates exist', () => {
    const assessment = assessed([matchingIssue]);

    expect(assessment.kind).toBe('unknown_outcome');
    expect(assessment.candidates.map((candidate) => candidate.issueKey)).toEqual(['PROJ-1']);
    expect(assessment.allowedConfirmations).toEqual(['confirm_match', 'confirm_absent_then_retry']);
  });

  it('never auto-creates when no candidates match, only confirm_absent_then_retry', () => {
    const assessment = assessed([]);

    expect(assessment.allowedConfirmations).toEqual(['confirm_absent_then_retry']);
    expect(assessment.candidates).toHaveLength(0);
  });

  it('refuses to assess a step that is not an unobserved create', () => {
    const succeeded = assessRecovery(
      { ...inFlightCreate, state: 'succeeded' },
      context,
      [matchingIssue],
      now,
    );
    const placement = assessRecovery(
      { stepId: 'draft-1:place', step: 'place', state: 'in_flight' },
      context,
      [],
      now,
    );

    for (const result of [succeeded, placement]) {
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

describe('validateRecoveryDecision', () => {
  it('accepts a match confirmation for one of the candidate issue keys', () => {
    const result = validateRecoveryDecision(assessed([matchingIssue]), {
      kind: 'confirm_match',
      issueKey: 'PROJ-1',
    });

    expect(result.ok).toBe(true);
  });

  it('accepts confirming the issue is absent even when candidates exist', () => {
    const result = validateRecoveryDecision(assessed([matchingIssue]), {
      kind: 'confirm_absent_then_retry',
    });

    expect(result.ok).toBe(true);
  });

  it('rejects a match confirmation for an issue key that is not a candidate', () => {
    const outsider = validateRecoveryDecision(assessed([matchingIssue]), {
      kind: 'confirm_match',
      issueKey: 'PROJ-2',
    });
    const noCandidates = validateRecoveryDecision(assessed([]), {
      kind: 'confirm_match',
      issueKey: 'PROJ-1',
    });

    for (const result of [outsider, noCandidates]) {
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('validation_failed');
    }
  });
});
