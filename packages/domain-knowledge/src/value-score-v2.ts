// SPDX-License-Identifier: Apache-2.0
// Value score: how much a unit matters, from five bounded terms. Recurrence informs importance
// but never changes whether a proposal is accepted.

import { computeCleanOutcomeUsage } from './outcome-verification';
import type { UnitStatus } from './unit';

export const VALUE_WEIGHTS = {
  importance: 0.3,
  usage: 0.25,
  centrality: 0.15,
  checkRecency: 0.15,
  riskIfWrong: 0.15,
} as const;

export const DEPRECATION_THRESHOLD = 0.2;

export type OwnerImportance = 'high' | 'normal' | 'low';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** Owner-declared importance wins; otherwise it is inferred from independent recurrences. */
export function importance(owner: OwnerImportance | null, independentRecurrences: number): number {
  switch (owner) {
    case 'high':
      return 1;
    case 'normal':
      return 0.6;
    case 'low':
      return 0.3;
    case null:
      return Math.min(1, 0.3 + 0.1 * Math.max(0, independentRecurrences));
    default: {
      const unreachable: never = owner;
      throw new Error(`unhandled owner importance ${String(unreachable)}`);
    }
  }
}

/** Halves every half-life; a null half-life never decays. */
export function checkRecency(elapsedDays: number, effectiveHalfLifeDays: number | null): number {
  if (effectiveHalfLifeDays === null || effectiveHalfLifeDays <= 0) {
    return effectiveHalfLifeDays === null ? 1 : 0;
  }
  return clamp01(0.5 ** (Math.max(0, elapsedDays) / effectiveHalfLifeDays));
}

export type ValueScoreInput = {
  readonly lockedT1: boolean;
  readonly owner: OwnerImportance | null;
  readonly independentRecurrences: number;
  readonly cleanWorkItems180d: number;
  readonly centralityPercentile: number;
  readonly elapsedDays: number;
  readonly effectiveHalfLifeDays: number | null;
  readonly highImpact: boolean;
};

/** Weighted sum in [0, 1]; a locked principle has no score and is never a deprecation candidate. */
export function valueScore(input: ValueScoreInput): number | null {
  if (input.lockedT1) {
    return null;
  }
  return (
    VALUE_WEIGHTS.importance * clamp01(importance(input.owner, input.independentRecurrences)) +
    VALUE_WEIGHTS.usage * clamp01(computeCleanOutcomeUsage(input.cleanWorkItems180d)) +
    VALUE_WEIGHTS.centrality * clamp01(input.centralityPercentile) +
    VALUE_WEIGHTS.checkRecency * checkRecency(input.elapsedDays, input.effectiveHalfLifeDays) +
    VALUE_WEIGHTS.riskIfWrong * (input.highImpact ? 1 : 0.5)
  );
}

export type RecurrenceEvent = {
  readonly originKey: string | null;
  readonly workItemId: string | null;
  readonly withdrawn: boolean;
};

/** Copies of one origin and repeats within one work item count once; withdrawn events count zero. */
export function independentRecurrences(events: readonly RecurrenceEvent[]): number {
  const origins = new Set<string>();
  const workItems = new Set<string>();
  for (const event of events) {
    if (event.withdrawn) {
      continue;
    }
    if (event.originKey !== null) {
      origins.add(event.originKey);
    }
    if (event.workItemId !== null) {
      workItems.add(event.workItemId);
    }
  }
  return origins.size + workItems.size;
}

export type DeprecationInput = {
  readonly valueScore: number | null;
  readonly status: UnitStatus | 'disputed' | 'stale';
  readonly uncheckedDays: number;
  readonly effectiveHalfLifeDays: number | null;
};

/** Proposes deprecation for a low-value unit that is superseded, disputed or long unchecked. */
export function shouldProposeDeprecation(input: DeprecationInput): boolean {
  if (input.valueScore === null || input.valueScore >= DEPRECATION_THRESHOLD) {
    return false;
  }
  const longUnchecked =
    input.effectiveHalfLifeDays !== null && input.uncheckedDays > 2 * input.effectiveHalfLifeDays;
  return input.status === 'superseded' || input.status === 'disputed' || longUnchecked;
}
