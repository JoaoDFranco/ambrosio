// SPDX-License-Identifier: Apache-2.0
// Confidence band calibration: Brier score, reliability buckets and calibration proposals.
// A proposal is advice for an owner and is never applied directly.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { Confidence } from '@ambrosio/schemas';

export type ConfidenceBand = Confidence;

export type CalibrationVersion = {
  readonly version: number;
  readonly bands: Readonly<Record<ConfidenceBand, number>>;
};

export const CALIBRATION_V1: CalibrationVersion = {
  version: 1,
  bands: { verified: 0.95, supported: 0.8, inferred: 0.55, stale: 0.5, disputed: 0.3 },
};

export const CALIBRATION_MIN_OBSERVATIONS = 200;
export const CALIBRATION_GAP_THRESHOLD = 0.1;

/** A predicted probability and the verified outcome (1 when the claim held). */
export type Obs = { readonly p: number; readonly y: 0 | 1 };

export type ReliabilityBucket = {
  readonly lower: number;
  readonly upper: number;
  readonly meanP: number;
  readonly meanY: number;
  readonly n: number;
};

function mean(values: readonly number[]): number {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total / values.length;
}

/** Mean squared error between predicted probability and outcome; requires at least one row. */
export function brierScore(obs: readonly Obs[]): number {
  if (obs.length === 0) {
    throw new Error('brierScore requires at least one observation');
  }
  return mean(obs.map((entry) => (entry.p - entry.y) ** 2));
}

/** Like {@link brierScore} but an empty observation set is a validation failure. */
export function brierScoreResult(obs: readonly Obs[]): Result<number, AppError> {
  if (obs.length === 0) {
    return err(appError('validation_failed', 'Brier score needs at least one observation'));
  }
  return ok(brierScore(obs));
}

/** Groups observations into equal-width probability buckets; empty buckets are omitted. */
export function reliabilityBuckets(
  obs: readonly Obs[],
  bucketCount: number = 10,
): readonly ReliabilityBucket[] {
  const grouped: Obs[][] = Array.from({ length: bucketCount }, () => []);
  for (const entry of obs) {
    const index = Math.min(bucketCount - 1, Math.max(0, Math.floor(entry.p * bucketCount)));
    grouped[index]?.push(entry);
  }
  const buckets: ReliabilityBucket[] = [];
  grouped.forEach((members, index) => {
    if (members.length === 0) {
      return;
    }
    buckets.push({
      lower: index / bucketCount,
      upper: (index + 1) / bucketCount,
      meanP: mean(members.map((entry) => entry.p)),
      meanY: mean(members.map((entry) => entry.y)),
      n: members.length,
    });
  });
  return buckets;
}

export type CalibrationProposal =
  | { readonly propose: false }
  | { readonly propose: true; readonly newP: number; readonly nextVersion: number };

/** Proposes a new band probability only with enough evidence and a clear calibration gap. */
export function calibrationProposal(input: {
  readonly flavour: string;
  readonly band: ConfidenceBand;
  readonly obs: readonly Obs[];
  readonly current: CalibrationVersion;
}): CalibrationProposal {
  if (input.obs.length < CALIBRATION_MIN_OBSERVATIONS) {
    return { propose: false };
  }
  const meanP = mean(input.obs.map((entry) => entry.p));
  const meanY = mean(input.obs.map((entry) => entry.y));
  const gap = Math.round(Math.abs(meanP - meanY) * 1e9) / 1e9;
  if (gap <= CALIBRATION_GAP_THRESHOLD) {
    return { propose: false };
  }
  return {
    propose: true,
    newP: Math.round(meanY * 100) / 100,
    nextVersion: input.current.version + 1,
  };
}

export type RecheckItem = {
  readonly unitId: string;
  readonly p: number;
  readonly impactWeight: number;
};

export type RecheckPriority = RecheckItem & { readonly expectedError: number };

/** Orders units by expected error times impact, highest first, ties by unit id. */
export function recheckPriority(items: readonly RecheckItem[]): readonly RecheckPriority[] {
  return items
    .map((item) => ({ ...item, expectedError: item.p * (1 - item.p) * item.impactWeight }))
    .sort((left, right) => {
      if (right.expectedError !== left.expectedError) {
        return right.expectedError - left.expectedError;
      }
      return left.unitId < right.unitId ? -1 : left.unitId > right.unitId ? 1 : 0;
    });
}
