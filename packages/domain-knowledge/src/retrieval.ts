// SPDX-License-Identifier: Apache-2.0
// Hybrid retrieval fusion, scoring, policy filters and deterministic ranking.
// Superseded by query-shaper-v2, rrf-and-rerank-v2 and damped-graph-expansion; kept for callers
// that still use the first-generation pipeline.

import { parseIso, type Iso8601 } from '@ambrosio/kernel';
import { settingDefault } from '@ambrosio/schemas';

import { isCrossWorkspaceAllowed, type WorkspaceLinkPolicy } from './relations';
import type { Classification, Confidence, UnitStatus } from './unit';

// Default chosen: reciprocal rank fusion constant from Cormack et al.
export const RRF_K = 60 as const;

// Default chosen: hybrid ranking boosts and penalties; confidence bands adjust score only and
// are not hard filters during policy application.
export const RETRIEVAL_WEIGHTS = {
  confidenceVerified: 0.15,
  confidenceSupported: 0.1,
  confidenceInferred: 0.05,
  confidenceDisputed: -0.05,
  confidenceStale: -0.1,
  humanConfirmed: 0.12,
  freshnessMax: 0.1,
  freshnessHalfLifeDays: 90,
  hopPenalty: 0.08,
  acceptedOverProposed: 0.25,
  staleFlagPenalty: -0.08,
  disputedFlagPenalty: -0.08,
} as const;

export const DEFAULT_MAX_HOPS = settingDefault('retrieval.maxHops');

export const RETRIEVAL_CHANNELS = [
  'structural',
  'lexical',
  'trigram',
  'semantic',
  'graph',
] as const;
export type RetrievalChannel = (typeof RETRIEVAL_CHANNELS)[number];

export type RetrievalCandidate = {
  readonly unitKey: string;
  readonly revision: number;
  readonly workspaceId: string;
  readonly classification: Classification;
  readonly status: UnitStatus;
  readonly hops: number;
  readonly confidence: Confidence;
  readonly humanConfirmed: boolean;
  readonly lastVerifiedAt: Iso8601 | null;
  readonly stale?: boolean;
  readonly disputed?: boolean;
};

export type RankedRetrievalCandidate = RetrievalCandidate & {
  readonly score: number;
  readonly channels: readonly RetrievalChannel[];
};

export type ChannelCandidateLists = Partial<
  Record<RetrievalChannel, readonly RetrievalCandidate[]>
>;

export type ApplyPolicyFiltersOptions = {
  readonly queryWorkspaceId: string;
  readonly linkPolicy: WorkspaceLinkPolicy;
  readonly maxHops?: number;
};

export type RankCandidatesInput = {
  readonly queryWorkspaceId: string;
  readonly linkPolicy: WorkspaceLinkPolicy;
  readonly now: Iso8601;
  readonly semanticEnabled: boolean;
  readonly maxHops?: number;
  readonly channels: ChannelCandidateLists;
  readonly rerankScores?: ReadonlyMap<string, number>;
};

type FusionEntry = {
  readonly rrfScore: number;
  readonly channels: readonly RetrievalChannel[];
};

function candidateId(candidate: Pick<RetrievalCandidate, 'unitKey' | 'revision'>): string {
  return `${candidate.unitKey}@r${candidate.revision}`;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function daysBetween(start: Date, end: Date): number {
  return (end.getTime() - start.getTime()) / 86_400_000;
}

function activeChannels(
  channels: ChannelCandidateLists,
  semanticEnabled: boolean,
): readonly RetrievalChannel[] {
  return RETRIEVAL_CHANNELS.filter((channel) => {
    if (channel === 'semantic' && !semanticEnabled) {
      return false;
    }
    const list = channels[channel];
    return list !== undefined && list.length > 0;
  });
}

/** Fuses per-channel ranked lists with reciprocal rank fusion; empty channels contribute nothing. */
export function fuseRrf(
  channels: ChannelCandidateLists,
  semanticEnabled: boolean,
): ReadonlyMap<string, FusionEntry> {
  const scores = new Map<string, number>();
  const channelSets = new Map<string, RetrievalChannel[]>();

  for (const channel of activeChannels(channels, semanticEnabled)) {
    const list = channels[channel];
    if (!list) {
      continue;
    }
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!entry) {
        continue;
      }
      const id = candidateId(entry);
      const rank = index + 1;
      const contribution = 1 / (RRF_K + rank);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
      const existing = channelSets.get(id) ?? [];
      existing.push(channel);
      channelSets.set(id, existing);
    }
  }

  const fused = new Map<string, FusionEntry>();
  for (const [id, rrfScore] of scores) {
    fused.set(id, { rrfScore, channels: channelSets.get(id) ?? [] });
  }
  return fused;
}

function mergeCandidates(
  channels: ChannelCandidateLists,
  semanticEnabled: boolean,
): ReadonlyMap<string, RetrievalCandidate> {
  const merged = new Map<string, RetrievalCandidate>();
  for (const channel of activeChannels(channels, semanticEnabled)) {
    const list = channels[channel];
    if (!list) {
      continue;
    }
    for (const candidate of list) {
      const id = candidateId(candidate);
      if (!merged.has(id)) {
        merged.set(id, candidate);
      }
    }
  }
  return merged;
}

function confidenceBoost(confidence: Confidence): number {
  switch (confidence) {
    case 'verified':
      return RETRIEVAL_WEIGHTS.confidenceVerified;
    case 'supported':
      return RETRIEVAL_WEIGHTS.confidenceSupported;
    case 'inferred':
      return RETRIEVAL_WEIGHTS.confidenceInferred;
    case 'disputed':
      return RETRIEVAL_WEIGHTS.confidenceDisputed;
    case 'stale':
      return RETRIEVAL_WEIGHTS.confidenceStale;
    default: {
      const _exhaustive: never = confidence;
      return _exhaustive;
    }
  }
}

/** Applies ranking boosts and penalties on top of a fused base score. */
export function scoreCandidate(
  candidate: RetrievalCandidate,
  now: Iso8601,
  baseScore: number,
): number {
  let score = baseScore + confidenceBoost(candidate.confidence);
  if (candidate.humanConfirmed) {
    score += RETRIEVAL_WEIGHTS.humanConfirmed;
  }
  score -= candidate.hops * RETRIEVAL_WEIGHTS.hopPenalty;
  if (candidate.status === 'accepted') {
    score += RETRIEVAL_WEIGHTS.acceptedOverProposed;
  }
  if (candidate.stale) {
    score += RETRIEVAL_WEIGHTS.staleFlagPenalty;
  }
  if (candidate.disputed) {
    score += RETRIEVAL_WEIGHTS.disputedFlagPenalty;
  }
  if (candidate.lastVerifiedAt !== null) {
    const verifiedAt = parseIso(candidate.lastVerifiedAt);
    const at = parseIso(now);
    if (verifiedAt.ok && at.ok) {
      const ageDays = daysBetween(verifiedAt.value, at.value);
      if (ageDays > 0) {
        const factor = 0.5 ** (ageDays / RETRIEVAL_WEIGHTS.freshnessHalfLifeDays);
        score += RETRIEVAL_WEIGHTS.freshnessMax * factor;
      } else {
        score += RETRIEVAL_WEIGHTS.freshnessMax;
      }
    }
  }
  return score;
}

/** Drops policy-blocked candidates; stale and disputed units are kept for downstream ranking. */
export function applyPolicyFilters(
  candidates: readonly RetrievalCandidate[],
  options: ApplyPolicyFiltersOptions,
): readonly RetrievalCandidate[] {
  const maxHops = options.maxHops ?? DEFAULT_MAX_HOPS;
  const kept: RetrievalCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.classification === 'restricted') {
      continue;
    }
    if (
      candidate.status === 'rejected' ||
      candidate.status === 'deprecated' ||
      candidate.status === 'superseded'
    ) {
      continue;
    }
    if (candidate.hops > maxHops) {
      continue;
    }
    if (candidate.workspaceId !== options.queryWorkspaceId) {
      if (
        !isCrossWorkspaceAllowed(
          options.queryWorkspaceId,
          candidate.workspaceId,
          options.linkPolicy,
        )
      ) {
        continue;
      }
    }
    kept.push(candidate);
  }
  return kept;
}

function flagRank(candidate: RetrievalCandidate): number {
  return (candidate.stale ? 1 : 0) + (candidate.disputed ? 1 : 0);
}

function filterChannelLists(
  channels: ChannelCandidateLists,
  semanticEnabled: boolean,
  options: ApplyPolicyFiltersOptions,
): ChannelCandidateLists {
  const filtered: ChannelCandidateLists = {};
  for (const channel of activeChannels(channels, semanticEnabled)) {
    const list = channels[channel];
    if (list) {
      filtered[channel] = applyPolicyFilters(list, options);
    }
  }
  return filtered;
}

/** Filters, fuses, scores and sorts candidates; optional rerank scores replace the computed score. */
export function rankCandidates(input: RankCandidatesInput): readonly RankedRetrievalCandidate[] {
  const filterOptions: ApplyPolicyFiltersOptions = {
    queryWorkspaceId: input.queryWorkspaceId,
    linkPolicy: input.linkPolicy,
    maxHops: input.maxHops,
  };
  const policyChannels = filterChannelLists(input.channels, input.semanticEnabled, filterOptions);
  const fused = fuseRrf(policyChannels, input.semanticEnabled);
  const merged = mergeCandidates(policyChannels, input.semanticEnabled);
  const filtered = [...merged.values()];

  const ranked: RankedRetrievalCandidate[] = filtered.map((candidate) => {
    const id = candidateId(candidate);
    const fusion = fused.get(id);
    const channels = fusion?.channels ?? [];
    const rerank = input.rerankScores?.get(id);
    const score =
      rerank !== undefined ? rerank : scoreCandidate(candidate, input.now, fusion?.rrfScore ?? 0);
    return { ...candidate, score, channels };
  });

  ranked.sort((left, right) => {
    if (left.score !== right.score) {
      return right.score - left.score;
    }
    const leftFlags = flagRank(left);
    const rightFlags = flagRank(right);
    if (leftFlags !== rightFlags) {
      return leftFlags - rightFlags;
    }
    const keyOrder = compareCodeUnits(left.unitKey, right.unitKey);
    if (keyOrder !== 0) {
      return keyOrder;
    }
    return left.revision - right.revision;
  });

  return ranked;
}

export function buildManifestReason(candidate: RankedRetrievalCandidate): string {
  if (candidate.channels.length === 0) {
    return 'retrieval rank';
  }
  return `channels: ${candidate.channels.join(', ')}`;
}
