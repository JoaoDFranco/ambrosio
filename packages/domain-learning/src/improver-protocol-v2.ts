// SPDX-License-Identifier: Apache-2.0
// Improver protocol: adaptation-locus check, four-arm decision, break rate and harness freeze.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { BagLayer } from '@ambrosio/schemas';

export const ADAPTATION_LOCUS_VALUES = ['external-state', 'in-context', 'parametric'] as const;
export type ImproverAdaptationLocus = (typeof ADAPTATION_LOCUS_VALUES)[number];

export type ImproverCandidateV2 = {
  readonly id: string;
  readonly adaptationLocus: ImproverAdaptationLocus;
  readonly layer: BagLayer;
  readonly consumingAgentProfiles: readonly string[];
};

/** Default in-context candidate for legacy improver planning tied to one agent profile. */
export function defaultImproverCandidate(agentKey: string): ImproverCandidateV2 {
  return {
    id: `${agentKey}:in-context`,
    adaptationLocus: 'in-context',
    layer: 'personal',
    consumingAgentProfiles: [agentKey],
  };
}

export type ArmScores = {
  readonly baseline: number;
  readonly equalToken: number;
  readonly noBag: number;
  readonly candidate: number;
};

export type ImproverReport = {
  readonly targetFailuresFixedShare: number;
  readonly breakRate: number;
  readonly collapseMetrics: {
    readonly tokensBefore: number;
    readonly tokensAfter: number;
    readonly referenceCoverageBefore: number;
    readonly referenceCoverageAfter: number;
  };
};

export type ImproverDecision =
  | { readonly kind: 'propose' }
  | { readonly kind: 'suppress_prefer_equal_token' }
  | { readonly kind: 'block'; readonly reason: string };

export type ImproverDecisionInput = {
  readonly candidate: ImproverCandidateV2;
  readonly scores: ArmScores;
  readonly report: ImproverReport;
  readonly maxBreakRate: number;
  readonly safetyRegression: boolean;
  readonly evaluatedProfiles: readonly string[];
};

export type PreviouslyPassingCase = {
  /** One entry per repeat; true means the case passed on that repeat. */
  readonly repeats: readonly boolean[];
};

export type HarnessFreezeInput = {
  readonly split: 'tuning' | 'held-out';
  readonly accuracyBefore: number;
  readonly accuracyAfter: number;
  readonly safetyRegressions: number;
  readonly sha256: string;
};

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const BREAKING_FAILURE_REPEATS = 2;

/**
 * The improver changes external state or context only. A candidate that declares no locus, an
 * unknown locus or a parametric one is refused, because the declaration is checked at run time
 * even though the type requires it.
 */
export function assertAdaptationLocus(c: ImproverCandidateV2): Result<void, AppError> {
  const declared: unknown = c.adaptationLocus;
  if (!ADAPTATION_LOCUS_VALUES.some((value) => value === declared)) {
    return err(
      appError('invariant_violated', 'improver candidates must declare an adaptation locus'),
    );
  }
  if (c.adaptationLocus === 'parametric') {
    return err(
      appError('invariant_violated', 'improver candidates must not adapt model parameters'),
    );
  }
  return ok(undefined);
}

/** Decides whether a candidate change may be proposed, suppressed in favour of equal-token, or blocked. */
export function decideImprover(input: ImproverDecisionInput): ImproverDecision {
  const locus = assertAdaptationLocus(input.candidate);
  if (!locus.ok) {
    return { kind: 'block', reason: locus.error.message };
  }
  if (input.scores.candidate < input.scores.noBag) {
    return { kind: 'block', reason: 'candidate scores below the no-bag arm' };
  }
  if (input.safetyRegression) {
    return { kind: 'block', reason: 'candidate causes a safety regression' };
  }
  if (input.report.breakRate > input.maxBreakRate) {
    return { kind: 'block', reason: 'break rate exceeds the allowed maximum' };
  }
  if (input.candidate.layer === 'team') {
    const evaluated = new Set(input.evaluatedProfiles);
    for (const profile of input.candidate.consumingAgentProfiles) {
      if (!evaluated.has(profile)) {
        return { kind: 'block', reason: 'team reference not evaluated for every consuming agent' };
      }
    }
  }
  if (input.scores.candidate <= input.scores.equalToken) {
    return { kind: 'suppress_prefer_equal_token' };
  }
  return { kind: 'propose' };
}

/** Share of previously passing cases that fail in at least two of their repeats. */
export function breakRate(previouslyPassing: readonly PreviouslyPassingCase[]): number {
  if (previouslyPassing.length === 0) {
    return 0;
  }
  let broken = 0;
  for (const item of previouslyPassing) {
    const failures = item.repeats.filter((passed) => !passed).length;
    if (failures >= BREAKING_FAILURE_REPEATS) {
      broken += 1;
    }
  }
  return broken / previouslyPassing.length;
}

/** A harness library freezes only after improving held-out accuracy with no safety regression. */
export function freezeHarnessLibrary(
  input: HarnessFreezeInput,
): Result<{ readonly version: string }, AppError> {
  if (input.split !== 'held-out') {
    return err(
      appError('precondition_failed', 'harness library freezes only on the held-out split'),
    );
  }
  if (!SHA256_HEX.test(input.sha256)) {
    return err(appError('validation_failed', 'harness library digest must be 64 hex characters'));
  }
  if (!(input.accuracyAfter > input.accuracyBefore)) {
    return err(
      appError('precondition_failed', 'held-out accuracy must improve before the library freezes'),
    );
  }
  if (input.safetyRegressions !== 0) {
    return err(
      appError('invariant_violated', 'harness library cannot freeze with safety regressions'),
    );
  }
  return ok({ version: input.sha256.slice(0, 12) });
}
