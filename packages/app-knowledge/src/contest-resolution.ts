// SPDX-License-Identifier: Apache-2.0
// The capability that lets the exact-accept transaction stage the proposals of a contest resolution.

declare const contestResolutionBrand: unique symbol;

export type ContestDecision = 'supersede' | 'coexist';

/**
 * Proof that a contest resolution is running. Only the contest service issues one, so the accept
 * path stages a proposal that resolves a contest only inside that service's own transaction.
 */
export type ContestResolution = {
  readonly contestId: string;
  readonly decision: ContestDecision;
  readonly [contestResolutionBrand]: true;
};

export function issueContestResolution(
  contestId: string,
  decision: ContestDecision,
): ContestResolution {
  return Object.freeze({ contestId, decision }) as ContestResolution;
}
