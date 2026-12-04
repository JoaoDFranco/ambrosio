// SPDX-License-Identifier: Apache-2.0
// Principle challenges: raise a question when evidence moves against a principle. A challenge
// never edits the principle text; an owner decides.

export const CHALLENGE_WINDOW_DAYS = 30;
export const CONTRADICTION_THRESHOLD = 3;

const MS_PER_DAY = 86_400_000;

const DEPENDENCY_CHALLENGE_STATUSES: ReadonlySet<string> = new Set([
  'stale',
  'disputed',
  'deprecated',
  'superseded',
]);

export type ChallengeTrigger = 'dependency' | 'contradictions' | 'sweep';

export type ChallengeInput = {
  readonly principleId: string;
  readonly dependsOn: readonly { readonly status: string }[];
  readonly contradictingVerdicts: readonly { readonly at: Date; readonly artifactId: string }[];
  readonly sweepNonCompliance: boolean;
  readonly now: Date;
};

export type ChallengeDecision =
  | { readonly challenge: false }
  | {
      readonly challenge: true;
      readonly trigger: ChallengeTrigger;
      readonly riskClass: 'D';
      readonly question: string;
    };

function distinctRecentArtifacts(input: ChallengeInput): number {
  const earliest = input.now.getTime() - CHALLENGE_WINDOW_DAYS * MS_PER_DAY;
  const artifacts = new Set<string>();
  for (const verdict of input.contradictingVerdicts) {
    const at = verdict.at.getTime();
    if (at >= earliest && at <= input.now.getTime()) {
      artifacts.add(verdict.artifactId);
    }
  }
  return artifacts.size;
}

/** Decides whether a principle needs an owner question; the first matching trigger wins. */
export function evaluateChallenge(input: ChallengeInput): ChallengeDecision {
  if (input.dependsOn.some((dependency) => DEPENDENCY_CHALLENGE_STATUSES.has(dependency.status))) {
    return {
      challenge: true,
      trigger: 'dependency',
      riskClass: 'D',
      question: `A source this principle depends on is no longer current. Does principle ${input.principleId} still hold?`,
    };
  }
  const contradictions = distinctRecentArtifacts(input);
  if (contradictions >= CONTRADICTION_THRESHOLD) {
    return {
      challenge: true,
      trigger: 'contradictions',
      riskClass: 'D',
      question: `${contradictions} distinct artifacts in the last ${CHALLENGE_WINDOW_DAYS} days contradicted principle ${input.principleId}. Should it change?`,
    };
  }
  if (input.sweepNonCompliance) {
    return {
      challenge: true,
      trigger: 'sweep',
      riskClass: 'D',
      question: `A sweep found work that does not follow principle ${input.principleId}. Is the principle still the intended practice?`,
    };
  }
  return { challenge: false };
}

/** Calendar review applies only to principles without dependencies to watch. */
export function calendarReviewApplies(dependsOn: readonly unknown[]): boolean {
  return dependsOn.length === 0;
}
