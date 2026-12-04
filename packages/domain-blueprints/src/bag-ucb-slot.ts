// SPDX-License-Identifier: Apache-2.0
// Exploration slot: one upper-confidence-bound pick reserved ahead of greedy bag selection.

import { sha256Hex } from '@ambrosio/kernel';

export const BAG_UCB_EXPLORATION_FACTOR = 0.5;

export type ExplorationCandidate = {
  readonly refId: string;
  readonly weight: number;
  readonly n: number;
  readonly tokens: number;
  readonly relevant: boolean;
  readonly confirmed: boolean;
};

export type ExplorationInput = {
  readonly candidates: readonly ExplorationCandidate[];
  readonly selectedIds: ReadonlySet<string>;
  readonly t: number;
  readonly budgetTokens: number;
  readonly share: number;
  readonly workItemId: string;
  readonly scopeLocked: boolean;
  readonly highRisk: boolean;
};

export type ExplorationPick = { readonly refId: string; readonly score: number };

function explorationScore(candidate: ExplorationCandidate, t: number): number {
  if (candidate.n === 0) {
    return Number.MAX_SAFE_INTEGER;
  }
  return (
    candidate.weight +
    BAG_UCB_EXPLORATION_FACTOR * Math.sqrt(Math.log(Math.max(t, 1)) / candidate.n)
  );
}

/** Picks at most one relevant, confirmed, unselected reference that fits the exploration slot. */
export function selectExplorationReference(input: ExplorationInput): ExplorationPick | null {
  if (input.scopeLocked || input.highRisk) {
    return null;
  }
  const slotTokens = Math.floor(input.budgetTokens * input.share);
  const scored: {
    readonly refId: string;
    readonly score: number;
    readonly n: number;
    readonly tie: string;
  }[] = [];
  for (const candidate of input.candidates) {
    if (!candidate.relevant || !candidate.confirmed || input.selectedIds.has(candidate.refId)) {
      continue;
    }
    if (candidate.tokens > slotTokens) {
      continue;
    }
    scored.push({
      refId: candidate.refId,
      score: explorationScore(candidate, input.t),
      n: candidate.n,
      tie: sha256Hex(`${input.workItemId}:${candidate.refId}`),
    });
  }
  scored.sort((left, right) => {
    const leftUnseen = left.n === 0 ? 0 : 1;
    const rightUnseen = right.n === 0 ? 0 : 1;
    if (leftUnseen !== rightUnseen) {
      return leftUnseen - rightUnseen;
    }
    if (left.score !== right.score) {
      return right.score - left.score;
    }
    return left.tie < right.tie ? -1 : left.tie > right.tie ? 1 : 0;
  });
  const winner = scored[0];
  if (winner === undefined) {
    return null;
  }
  return { refId: winner.refId, score: winner.score };
}
