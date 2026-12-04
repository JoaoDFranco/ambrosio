// SPDX-License-Identifier: Apache-2.0
// Evidence support: one weight per origin, so copies of one assertion count once, and
// synthetic evidence never supports an accepted unit on its own.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { AuthorityClass } from '@ambrosio/schemas';

export type SupportEvidence = {
  readonly originKey: string;
  readonly authorityClass: AuthorityClass;
  readonly weight: number;
  readonly stance: 'supports' | 'contradicts' | 'mentions';
  readonly withdrawn: boolean;
};

export const SYNTHETIC_ONLY_FLAG = '[SYNTHETIC ONLY]';

export const HIGH_IMPACT_FLAVOURS = [
  'business-rule',
  'metric-definition',
  'feature-flag',
  'data-flow',
  'decision',
  'policy-rule',
] as const;

const HIGH_IMPACT_PERCENTILE = 0.9;

function clamp01(value: number): number {
  if (!(value > 0)) {
    return 0;
  }
  return value >= 1 ? 1 : value;
}

function liveSupport(evidence: readonly SupportEvidence[]): readonly SupportEvidence[] {
  return evidence.filter((item) => item.stance === 'supports' && !item.withdrawn);
}

function maxWeightPerOrigin(
  items: readonly SupportEvidence[],
): ReadonlyMap<string, SupportEvidence> {
  const best = new Map<string, SupportEvidence>();
  for (const item of items) {
    const current = best.get(item.originKey);
    if (current === undefined || clamp01(item.weight) > clamp01(current.weight)) {
      best.set(item.originKey, item);
    }
  }
  return best;
}

function isSyntheticOnly(live: readonly SupportEvidence[]): boolean {
  return live.length > 0 && live.every((item) => item.authorityClass === 'synthetic');
}

/** Noisy-OR over live supporting evidence with the strongest weight of each origin. */
export function supportScore(evidence: readonly SupportEvidence[]): {
  readonly score: number;
  readonly originCount: number;
  readonly syntheticOnly: boolean;
} {
  const live = liveSupport(evidence);
  const perOrigin = maxWeightPerOrigin(live);
  let product = 1;
  for (const item of perOrigin.values()) {
    product *= 1 - clamp01(item.weight);
  }
  return {
    score: clamp01(1 - product),
    originCount: perOrigin.size,
    syntheticOnly: isSyntheticOnly(live),
  };
}

/** Fails closed: synthetic-only support never accepts, and high-impact units need independence. */
export function assertAcceptable(input: {
  readonly evidence: readonly SupportEvidence[];
  readonly highImpact: boolean;
  readonly hasPassingCheck: boolean;
  readonly humanAuthored: boolean;
}): Result<void, AppError> {
  const live = liveSupport(input.evidence);
  if (live.length === 0) {
    if (input.humanAuthored) {
      return ok(undefined);
    }
    return err(
      appError('invariant_violated', 'accepted machine-authored units need supporting evidence'),
    );
  }
  if (isSyntheticOnly(live)) {
    return err(
      appError('invariant_violated', 'synthetic evidence alone cannot support an accepted unit'),
    );
  }
  if (input.highImpact && !input.hasPassingCheck && !input.humanAuthored) {
    const independent = new Set(
      live.filter((item) => item.authorityClass !== 'synthetic').map((item) => item.originKey),
    );
    if (independent.size < 2) {
      return err(
        appError(
          'precondition_failed',
          'a high-impact unit needs a passing check, human authorship or two independent origins',
          { independentOrigins: independent.size },
        ),
      );
    }
  }
  return ok(undefined);
}

/** High impact: a listed flavour, a high-risk scope, or the top tenth by value. */
export function isHighImpact(input: {
  readonly flavour: string;
  readonly highRiskScope: boolean;
  readonly valuePercentile: number;
}): boolean {
  return (
    (HIGH_IMPACT_FLAVOURS as readonly string[]).includes(input.flavour) ||
    input.highRiskScope ||
    input.valuePercentile >= HIGH_IMPACT_PERCENTILE
  );
}

/** Flags an already accepted unit whose live evidence is synthetic only. */
export function continuityFlags(evidence: readonly SupportEvidence[]): readonly string[] {
  return isSyntheticOnly(liveSupport(evidence)) ? [SYNTHETIC_ONLY_FLAG] : [];
}
