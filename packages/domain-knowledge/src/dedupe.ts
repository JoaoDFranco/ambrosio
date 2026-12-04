// SPDX-License-Identifier: Apache-2.0
// Candidate dedupe decisions against existing accepted units.

import type { UnitStatus } from './unit';

export const DEDUPE_OPS = ['ADD', 'UPDATE', 'NOOP'] as const;
export type DedupeOp = (typeof DEDUPE_OPS)[number];

/** Default chosen: statement similarity at or above this value selects UPDATE. */
export const DEDUPE_UPDATE_THRESHOLD = 0.85 as const;

/**
 * One retrieval hit. `similarity` is the retrieval score in [0, 1] and is the only input to the
 * UPDATE decision; a score that is not a finite number in that range never selects UPDATE.
 */
export type DedupeMatch = {
  readonly workspaceId: string;
  readonly unitKey: string;
  readonly flavour: string;
  readonly status: UnitStatus;
  readonly statement: string;
  readonly similarity: number;
};

export type DedupeCandidate = {
  readonly batchKey: string;
  readonly workspaceId: string;
  readonly flavour: string;
  readonly statement: string;
};

export type DedupeDecision = {
  readonly op: DedupeOp;
  readonly targetUnitKey: string | null;
  readonly candidate: DedupeCandidate;
};

export function normalizeStatement(statement: string): string {
  return statement.trim().toLowerCase().replace(/\s+/g, ' ');
}

function tokenSet(statement: string): Set<string> {
  const normalized = normalizeStatement(statement);
  if (normalized.length === 0) {
    return new Set<string>();
  }
  return new Set(normalized.split(' '));
}

/** Returns Jaccard similarity between two statements in the range [0, 1]. */
export function statementSimilarity(left: string, right: string): number {
  const leftTokens = tokenSet(left);
  const rightTokens = tokenSet(right);
  if (leftTokens.size === 0 && rightTokens.size === 0) {
    return 1;
  }
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) {
      intersection += 1;
    }
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isValidSimilarity(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function filterMatches(
  candidate: DedupeCandidate,
  matches: readonly DedupeMatch[],
): readonly DedupeMatch[] {
  return matches.filter(
    (match) =>
      match.workspaceId === candidate.workspaceId &&
      match.flavour === candidate.flavour &&
      match.status === 'accepted',
  );
}

/** Collapses duplicate candidates in one batch that share the same normalised statement. */
export function collapseBatchCandidates(
  candidates: readonly DedupeCandidate[],
): readonly DedupeCandidate[] {
  const seen = new Set<string>();
  const collapsed: DedupeCandidate[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.workspaceId}\u0000${candidate.flavour}\u0000${normalizeStatement(candidate.statement)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    collapsed.push(candidate);
  }
  return collapsed;
}

/** Chooses ADD, UPDATE, or NOOP for one candidate against retrieval matches. */
export function decideDedupe(
  candidate: DedupeCandidate,
  matches: readonly DedupeMatch[],
): DedupeDecision {
  const scoped = filterMatches(candidate, matches);
  const normalizedCandidate = normalizeStatement(candidate.statement);

  for (const match of scoped) {
    if (normalizeStatement(match.statement) === normalizedCandidate) {
      return { op: 'NOOP', targetUnitKey: match.unitKey, candidate };
    }
  }

  let bestKey: string | null = null;
  let bestSimilarity = 0;
  for (const match of scoped) {
    if (!isValidSimilarity(match.similarity)) {
      continue;
    }
    if (match.similarity >= DEDUPE_UPDATE_THRESHOLD && match.similarity > bestSimilarity) {
      bestSimilarity = match.similarity;
      bestKey = match.unitKey;
    }
  }

  if (bestKey !== null) {
    return { op: 'UPDATE', targetUnitKey: bestKey, candidate };
  }

  return { op: 'ADD', targetUnitKey: null, candidate };
}
