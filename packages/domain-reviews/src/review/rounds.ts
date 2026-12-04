// SPDX-License-Identifier: Apache-2.0
// Review rounds, verdict staleness and follow-up planning.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { Finding } from './finding';

export const REVIEW_ROUND_CAP = 3 as const;

export type ReviewVerdict = {
  readonly round: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly status: 'current' | 'stale';
};

export type ReviewRoundRecord = {
  readonly round: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly roundCap: number;
};

/** True only when the verdict head SHA and policy version match the active review snapshot. */
export function isVerdictCurrent(
  verdict: ReviewVerdict,
  headSha: string,
  policyVersion: string,
): boolean {
  if (verdict.status === 'stale') {
    return false;
  }
  return verdict.headSha === headSha && verdict.policyVersion === policyVersion;
}

/** Marks findings bound to a different head SHA as stale (new commits void earlier verdicts). */
export function markStaleOnNewCommit(
  findings: readonly Finding[],
  newHeadSha: string,
): readonly Finding[] {
  return findings.map((finding) => {
    if (finding.headSha === newHeadSha) {
      return finding;
    }
    return { ...finding, status: 'stale' as const };
  });
}

/** Marks findings stale when the active policy version changes. */
export function markStaleOnPolicyChange(
  findings: readonly Finding[],
  policyVersion: string,
): readonly Finding[] {
  return findings.map((finding) => {
    if (finding.policyVersion === policyVersion) {
      return finding;
    }
    return { ...finding, status: 'stale' as const };
  });
}

export function staleVerdict(verdict: ReviewVerdict): ReviewVerdict {
  return { ...verdict, status: 'stale' };
}

export function verdictFromRound(
  round: ReviewRoundRecord,
  status: ReviewVerdict['status'] = 'current',
): ReviewVerdict {
  return {
    round: round.round,
    headSha: round.headSha,
    policyVersion: round.policyVersion,
    status,
  };
}

/** Starts the next review round or refuses when the round cap is exceeded. */
export function startRound(
  previousRounds: readonly ReviewRoundRecord[],
  headSha: string,
  policyVersion: string,
  roundCap: number = REVIEW_ROUND_CAP,
): Result<ReviewRoundRecord, AppError> {
  const nextRound = previousRounds.length + 1;
  if (nextRound > roundCap) {
    return err(
      appError('budget_exceeded', 'review round cap exceeded', {
        recommendation: 'reconsider_approach',
      }),
    );
  }
  return ok({
    round: nextRound,
    headSha,
    policyVersion,
    roundCap,
  });
}

export type FollowUpRoundPlan = {
  readonly previousHeadSha: string;
  readonly newHeadSha: string;
  readonly diffRange: { readonly from: string; readonly to: string };
  readonly findings: readonly Finding[];
  readonly groupedByClass: Readonly<Record<string, readonly Finding[]>>;
};

/** Plans a follow-up round scoped to the new diff and excluding posted fingerprints. */
export function planFollowUpRound(
  previous: ReviewRoundRecord,
  newHeadSha: string,
  candidateFindings: readonly Finding[],
  postedFingerprints: ReadonlySet<string>,
): FollowUpRoundPlan {
  const posted = postedFingerprints;
  const filtered = candidateFindings.filter((finding) => {
    if (posted.has(finding.fingerprint)) {
      return false;
    }
    return finding.headSha === newHeadSha;
  });
  return {
    previousHeadSha: previous.headSha,
    newHeadSha,
    diffRange: { from: previous.headSha, to: newHeadSha },
    findings: filtered,
    groupedByClass: groupByBugClass(filtered),
  };
}

/** Groups findings by bug class so every instance of a class is flagged together. */
export function groupByBugClass(
  findings: readonly Finding[],
): Readonly<Record<string, readonly Finding[]>> {
  const groups: Record<string, Finding[]> = {};
  for (const finding of findings) {
    const bucket = groups[finding.class] ?? [];
    bucket.push(finding);
    groups[finding.class] = bucket;
  }
  const frozen: Record<string, readonly Finding[]> = {};
  for (const [key, value] of Object.entries(groups)) {
    frozen[key] = value;
  }
  return frozen;
}
