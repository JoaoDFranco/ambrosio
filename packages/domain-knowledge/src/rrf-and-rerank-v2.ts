// SPDX-License-Identifier: Apache-2.0
// Reciprocal rank fusion with rank bonuses and a position-aware rerank blend.

export const RRF_V2 = { k: 60, primaryWeight: 2.0, rank1Bonus: 0.05, rank2to3Bonus: 0.02 } as const;

export type CandidateChannel = 'lexical' | 'structural' | 'vector' | 'graph';

export type CandidateList = {
  readonly channel: CandidateChannel;
  readonly primary: boolean;
  readonly ids: readonly string[];
};

export type ScoreTrace = {
  readonly ranks: {
    readonly lexical: number | null;
    readonly structural: number | null;
    readonly vector: number | null;
  };
  readonly fusedScore: number;
  readonly rerankScore: number | null;
  readonly hopPath: readonly string[];
  readonly filtersPassed: readonly string[];
  readonly activityFactor: number;
  readonly anchoredCommitCount28d: number;
  readonly confidenceMethod: 'calibrated-band' | 'owner' | 'outcome';
  readonly calibrationVersion: number;
  readonly originBrain: string;
};

export type FusedCandidate = {
  readonly id: string;
  readonly fusedScore: number;
  readonly ranks: Readonly<Partial<Record<CandidateChannel, number>>>;
};

export type BlendedCandidate = {
  readonly id: string;
  readonly finalScore: number;
  readonly rerankScore: number | null;
};

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Fuses ranked lists: primary-query lists weigh double and the best rank earns one bonus. */
export function fuseV2(lists: readonly CandidateList[]): readonly FusedCandidate[] {
  const scores = new Map<string, number>();
  const bestRank = new Map<string, number>();
  const channelRanks = new Map<string, Partial<Record<CandidateChannel, number>>>();
  for (const list of lists) {
    const weight = list.primary ? RRF_V2.primaryWeight : 1;
    const seen = new Set<string>();
    list.ids.forEach((id, index) => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      const rank = index + 1;
      scores.set(id, (scores.get(id) ?? 0) + weight / (RRF_V2.k + rank));
      bestRank.set(id, Math.min(bestRank.get(id) ?? rank, rank));
      const ranks = channelRanks.get(id) ?? {};
      const previous = ranks[list.channel];
      channelRanks.set(id, { ...ranks, [list.channel]: Math.min(previous ?? rank, rank) });
    });
  }
  const fused: FusedCandidate[] = [];
  for (const [id, base] of scores) {
    const best = bestRank.get(id) ?? Number.POSITIVE_INFINITY;
    const bonus = best === 1 ? RRF_V2.rank1Bonus : best <= 3 ? RRF_V2.rank2to3Bonus : 0;
    fused.push({ id, fusedScore: base + bonus, ranks: channelRanks.get(id) ?? {} });
  }
  return fused.sort((a, b) => b.fusedScore - a.fusedScore || compareIds(a.id, b.id));
}

function normalise(values: readonly number[]): readonly number[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) {
    return values.map(() => 1);
  }
  return values.map((value) => (value - min) / (max - min));
}

function fusedWeight(position: number): number {
  if (position <= 3) {
    return 0.75;
  }
  if (position <= 10) {
    return 0.6;
  }
  return 0.4;
}

function ownRerankScore(rerank: Readonly<Record<string, number>>, id: string): number | undefined {
  if (!Object.hasOwn(rerank, id)) {
    return undefined;
  }
  const value = rerank[id];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Blends min-max normalised fused and rerank scores, trusting the fused order more at the top.
 * Candidates without a rerank score take the lowest rerank score in the set. Without any rerank
 * scores the fused order and scores pass through unchanged.
 */
export function blendRerank(
  fused: readonly { readonly id: string; readonly fusedScore: number }[],
  rerank: Readonly<Record<string, number>> | null,
): readonly BlendedCandidate[] {
  const ordered = [...fused].sort((a, b) => b.fusedScore - a.fusedScore || compareIds(a.id, b.id));
  const present =
    rerank === null
      ? []
      : ordered.flatMap((c) => {
          const score = ownRerankScore(rerank, c.id);
          return score === undefined ? [] : [score];
        });
  if (rerank === null || present.length === 0) {
    return ordered.map((c) => ({ id: c.id, finalScore: c.fusedScore, rerankScore: null }));
  }
  const floor = Math.min(...present);
  const rerankRaw = ordered.map((c) => ownRerankScore(rerank, c.id) ?? floor);
  const fusedNorm = normalise(ordered.map((c) => c.fusedScore));
  const rerankNorm = normalise(rerankRaw);
  const blended = ordered.map((c, index) => {
    const weight = fusedWeight(index + 1);
    return {
      id: c.id,
      previousRank: index,
      finalScore: weight * (fusedNorm[index] ?? 0) + (1 - weight) * (rerankNorm[index] ?? 0),
      rerankScore: ownRerankScore(rerank, c.id) ?? null,
    };
  });
  blended.sort((a, b) => b.finalScore - a.finalScore || a.previousRank - b.previousRank);
  return blended.map(({ id, finalScore, rerankScore }) => ({ id, finalScore, rerankScore }));
}
