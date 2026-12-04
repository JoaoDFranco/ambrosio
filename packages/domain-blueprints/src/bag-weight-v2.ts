// SPDX-License-Identifier: Apache-2.0
// Bag weight learning: outcome-driven exponential moving average with a per-layer half-life.

import type { BagLayer } from '@ambrosio/schemas';

export const BAG_HALF_LIFE_OUTCOMES = { personal: 8, team: 20, public: 30 } as const;
export const BAG_WEIGHT_BOUNDS = { min: 0.05, max: 0.95 } as const;
export const BAG_INITIAL_WEIGHT = 0.5;
export const BAG_MIN_OUTCOMES_FOR_SELECTION = 3;

/** Weight below which a public reference counts toward the maintainer flag streak. */
export const BAG_LOW_WEIGHT_THRESHOLD = 0.2;
export const BAG_LOW_STREAK_FLAG_LENGTH = 10;
export const BAG_RECALIBRATION_MIN_DAYS = 90;
export const BAG_RECALIBRATION_HALF_LIVES = [5, 10, 20, 40] as const;

export type BagSignalSource =
  | 'owner_comment'
  | 'colleague_comment'
  | 'ci'
  | 'ai_reviewer'
  | 'agent_self'
  | 'retrieval'
  | 'citation';

export type BagWeightState = {
  readonly referenceId: string;
  readonly layer: BagLayer;
  readonly weight: number;
  readonly outcomes: number;
  readonly seenPrIds: readonly string[];
  readonly lowStreak: number;
  readonly lockedT1: boolean;
};

export type BagWeightSignal = {
  readonly source: BagSignalSource;
  readonly prId: string;
  readonly blockedByPolicy: boolean;
  readonly halfLife?: number;
  /** When set, overrides the default target from the signal source (0 or 1). */
  readonly polarity?: 0 | 1;
};

export type BagWeightUpdate = {
  readonly state: BagWeightState;
  readonly maintainerFlag: boolean;
};

export type BagPredictionOutcome = {
  readonly predicted: number;
  readonly outcome: 0 | 1;
};

export type HalfLifeRecalibration =
  | { readonly propose: false }
  | {
      readonly propose: true;
      readonly h: (typeof BAG_RECALIBRATION_HALF_LIVES)[number];
      readonly brier: number;
    };

/** Learning rate of an exponential average whose evidence halves every `h` outcomes. */
export function learningRate(h: number): number {
  return 1 - 2 ** (-1 / h);
}

/**
 * Evidence target for a signal source: human and CI verdicts count fully, an AI reviewer counts
 * half, the agent's own judgement counts zero and retrieval or citation is not evidence.
 */
export function signalTarget(source: BagSignalSource): number | null {
  switch (source) {
    case 'owner_comment':
    case 'colleague_comment':
    case 'ci':
      return 1;
    case 'ai_reviewer':
      return 0.5;
    case 'agent_self':
      return 0;
    case 'retrieval':
    case 'citation':
      return null;
  }
}

function clipWeight(value: number): number {
  return Math.min(BAG_WEIGHT_BOUNDS.max, Math.max(BAG_WEIGHT_BOUNDS.min, value));
}

function withSeenPr(seen: readonly string[], prId: string): readonly string[] {
  return [...seen, prId].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Applies one outcome signal; unchanged state is returned when the signal is not evidence. */
export function updateBagWeight(state: BagWeightState, signal: BagWeightSignal): BagWeightUpdate {
  const unchanged: BagWeightUpdate = { state, maintainerFlag: false };
  const defaultTarget = signalTarget(signal.source);
  if (defaultTarget === null || signal.blockedByPolicy || state.lockedT1) {
    return unchanged;
  }
  const target = signal.polarity ?? defaultTarget;
  if (state.seenPrIds.includes(signal.prId)) {
    return unchanged;
  }
  if (
    signal.halfLife !== undefined &&
    (!Number.isFinite(signal.halfLife) || signal.halfLife <= 0)
  ) {
    return unchanged;
  }
  const halfLife = signal.halfLife ?? BAG_HALF_LIFE_OUTCOMES[state.layer];
  const rate = learningRate(halfLife);
  let weight = state.weight;
  if (signal.source !== 'agent_self') {
    const computed = state.weight + rate * (target - state.weight);
    weight = clipWeight(state.layer === 'public' ? Math.min(state.weight, computed) : computed);
  }
  let lowStreak = state.lowStreak;
  if (state.layer === 'public') {
    lowStreak = weight < BAG_LOW_WEIGHT_THRESHOLD ? state.lowStreak + 1 : 0;
  }
  const next: BagWeightState = {
    ...state,
    weight,
    outcomes: state.outcomes + 1,
    seenPrIds: withSeenPr(state.seenPrIds, signal.prId),
    lowStreak,
  };
  return {
    state: next,
    maintainerFlag: state.layer === 'public' && lowStreak >= BAG_LOW_STREAK_FLAG_LENGTH,
  };
}

function replayBrier(log: readonly BagPredictionOutcome[], h: number): number {
  const rate = learningRate(h);
  const first = log[0];
  let weight = first === undefined ? BAG_INITIAL_WEIGHT : first.predicted;
  let total = 0;
  for (const entry of log) {
    total += (weight - entry.outcome) ** 2;
    weight += rate * (entry.outcome - weight);
  }
  return total / log.length;
}

/** Proposes a different half-life only with at least 90 days of data and a strictly lower Brier score. */
export function proposeHalfLifeRecalibration(
  log: readonly BagPredictionOutcome[],
  currentH: number,
  daysOfData: number,
): HalfLifeRecalibration {
  if (daysOfData < BAG_RECALIBRATION_MIN_DAYS || log.length === 0) {
    return { propose: false };
  }
  const currentBrier = replayBrier(log, currentH);
  let best: {
    readonly h: (typeof BAG_RECALIBRATION_HALF_LIVES)[number];
    readonly brier: number;
  } | null = null;
  for (const h of BAG_RECALIBRATION_HALF_LIVES) {
    const brier = replayBrier(log, h);
    if (best === null || brier < best.brier) {
      best = { h, brier };
    }
  }
  if (best === null || best.h === currentH || !(best.brier < currentBrier)) {
    return { propose: false };
  }
  return { propose: true, h: best.h, brier: best.brier };
}
