// SPDX-License-Identifier: Apache-2.0
// Review finding lifecycle: verifier votes, bucketing and human verdict vocabulary.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type {
  FindingSeverity,
  FindingStatus,
  HumanVerdict,
  ReviewFinding,
} from '@ambrosio/schemas';
import {
  FINDING_STATUSES as SCHEMA_FINDING_STATUSES,
  HUMAN_VERDICTS as SCHEMA_HUMAN_VERDICTS,
} from '@ambrosio/schemas';

export type Finding = ReviewFinding;

/** Status values stored on review findings; aligned with the review tables. */
export const FINDING_STATUSES = SCHEMA_FINDING_STATUSES;

/** Human outcomes recorded on a finding, including stack-handled deferrals. */
export const HUMAN_VERDICTS = SCHEMA_HUMAN_VERDICTS;

export type { FindingSeverity, FindingStatus, HumanVerdict };

/** Default chosen: verifier agreement must reach at least half of cast votes, rounded up. */
export const VERIFIER_MAJORITY = 0.5 as const;

export type VerifierVoteInput = {
  readonly votes: number;
  readonly agree: number;
  readonly checkedBy: readonly string[];
};

export type CandidateFinding = Omit<ReviewFinding, 'verifier' | 'status'> & {
  readonly status?: FindingStatus;
  readonly verifier?: VerifierVoteInput;
};

function meetsVerifierMajority(votes: number, agree: number): boolean {
  if (votes <= 0) {
    return false;
  }
  return agree >= Math.ceil(votes * VERIFIER_MAJORITY);
}

function isStyleOnlyClass(className: string): boolean {
  return className.startsWith('style-');
}

function severityRank(severity: FindingSeverity): number {
  switch (severity) {
    case 'important':
      return 0;
    case 'nit':
      return 1;
    case 'pre_existing':
      return 2;
    default:
      return 3;
  }
}

/** Applies verifier votes; rejects correctness findings without a concrete scenario. */
export function applyVerifierVotes(
  candidate: CandidateFinding,
  votes: VerifierVoteInput,
  options: { readonly rubricRequiresStyle?: boolean } = {},
): Result<Finding, AppError> {
  if (candidate.dimension === 'correctness') {
    const scenario = candidate.scenario.trim();
    if (scenario.length === 0) {
      return err(appError('validation_failed', 'correctness findings require a concrete scenario'));
    }
  }

  if (isStyleOnlyClass(candidate.class) && !options.rubricRequiresStyle) {
    return err(appError('validation_failed', 'style-only finding dropped by verifier'));
  }

  if (!meetsVerifierMajority(votes.votes, votes.agree)) {
    return err(appError('validation_failed', 'verifier majority not met'));
  }

  const finding: Finding = {
    ...candidate,
    status: candidate.status ?? 'verified',
    verifier: {
      votes: votes.votes,
      agree: votes.agree,
      checkedBy: [...votes.checkedBy],
    },
  };
  return ok(finding);
}

export type FindingBucketName = 'Important' | 'Nit' | 'Pre-existing';

export type BucketedFindings = {
  readonly Important: readonly Finding[];
  readonly Nit: readonly Finding[];
  readonly 'Pre-existing': readonly Finding[];
};

function bucketNameForSeverity(severity: FindingSeverity): FindingBucketName {
  switch (severity) {
    case 'important':
      return 'Important';
    case 'nit':
      return 'Nit';
    case 'pre_existing':
      return 'Pre-existing';
    default:
      return 'Important';
  }
}

function compareFindings(a: Finding, b: Finding): number {
  const severityDelta = severityRank(a.severity) - severityRank(b.severity);
  if (severityDelta !== 0) {
    return severityDelta;
  }
  const pathDelta = a.location.path.localeCompare(b.location.path);
  if (pathDelta !== 0) {
    return pathDelta;
  }
  return a.location.startLine - b.location.startLine;
}

/** Ranks findings into Important, Nit and Pre-existing buckets in deterministic order. */
export function bucketFindings(findings: readonly Finding[]): BucketedFindings {
  const sorted = [...findings].sort(compareFindings);
  const important: Finding[] = [];
  const nit: Finding[] = [];
  const preExisting: Finding[] = [];
  for (const finding of sorted) {
    const name = bucketNameForSeverity(finding.severity);
    switch (name) {
      case 'Important':
        important.push(finding);
        break;
      case 'Nit':
        nit.push(finding);
        break;
      case 'Pre-existing':
        preExisting.push(finding);
        break;
      default:
        important.push(finding);
        break;
    }
  }
  return {
    Important: important,
    Nit: nit,
    'Pre-existing': preExisting,
  };
}

export function compareFindingSeverity(a: FindingSeverity, b: FindingSeverity): number {
  return severityRank(a) - severityRank(b);
}
