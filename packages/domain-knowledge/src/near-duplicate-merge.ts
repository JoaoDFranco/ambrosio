// SPDX-License-Identifier: Apache-2.0
// Near-duplicate detection inside one flavour and scope: character trigrams, 13-word MinHash and
// embedding cosine. Detection only proposes; an equivalence check by the caller confirms a merge.

import { normalizeStatement } from './dedupe';

export const NEAR_DUP = { trigram: 0.6, minhash13: 0.8, cosine: 0.9 } as const;

export const MINHASH_SHINGLE_WORDS = 13;

/** Fixed seeds so signatures are reproducible across runs; callers may pass their own. */
export const DEFAULT_MINHASH_SEEDS: readonly number[] = Array.from(
  { length: 64 },
  (_, index) => Math.imul(index + 1, 0x9e3779b1) >>> 0,
);

export type NearDuplicateUnit = {
  readonly id: string;
  readonly flavour: string;
  readonly scope: string;
  readonly text: string;
  readonly embedding?: readonly number[];
};

export type NearDuplicateSignal = 'trigram' | 'minhash' | 'cosine';

export type NearDuplicatePair = {
  readonly a: string;
  readonly b: string;
  readonly signal: NearDuplicateSignal;
  readonly score: number;
};

function jaccard<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): number {
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const item of left) {
    if (right.has(item)) {
      shared += 1;
    }
  }
  return shared / (left.size + right.size - shared);
}

function trigrams(text: string): Set<string> {
  const normalised = normalizeStatement(text);
  const grams = new Set<string>();
  if (normalised.length === 0) {
    return grams;
  }
  if (normalised.length < 3) {
    grams.add(normalised);
    return grams;
  }
  for (let index = 0; index + 3 <= normalised.length; index += 1) {
    grams.add(normalised.slice(index, index + 3));
  }
  return grams;
}

/** Jaccard similarity of character trigrams of the normalised texts. */
export function trigramSimilarity(a: string, b: string): number {
  return jaccard(trigrams(a), trigrams(b));
}

function fnv1a32(text: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash;
}

function shingles(text: string): readonly string[] {
  const normalised = normalizeStatement(text);
  if (normalised.length === 0) {
    return [];
  }
  const words = normalised.split(' ');
  if (words.length <= MINHASH_SHINGLE_WORDS) {
    return [words.join(' ')];
  }
  const result: string[] = [];
  for (let index = 0; index + MINHASH_SHINGLE_WORDS <= words.length; index += 1) {
    result.push(words.slice(index, index + MINHASH_SHINGLE_WORDS).join(' '));
  }
  return result;
}

function signature(text: string, seeds: readonly number[]): readonly number[] | null {
  const grams = shingles(text);
  if (grams.length === 0) {
    return null;
  }
  return seeds.map((seed) => Math.min(...grams.map((gram) => fnv1a32(gram, seed))));
}

/** MinHash estimate of the Jaccard similarity of 13-word shingles, one hash per supplied seed. */
export function minhash13Jaccard(a: string, b: string, seeds: readonly number[]): number {
  if (seeds.length === 0) {
    return 0;
  }
  const left = signature(a, seeds);
  const right = signature(b, seeds);
  if (left === null || right === null) {
    return 0;
  }
  let equal = 0;
  for (let index = 0; index < seeds.length; index += 1) {
    if (left[index] === right[index]) {
      equal += 1;
    }
  }
  return equal / seeds.length;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export type NearDuplicateOptions = {
  readonly semantic: boolean;
  readonly seeds?: readonly number[];
};

/** Pairs inside equal flavour and scope whose first signal at or over its threshold is reported once. */
export function findNearDuplicatePairs(
  units: readonly NearDuplicateUnit[],
  opts: NearDuplicateOptions,
): readonly NearDuplicatePair[] {
  const seeds = opts.seeds ?? DEFAULT_MINHASH_SEEDS;
  const pairs: NearDuplicatePair[] = [];
  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      const first = units[i];
      const second = units[j];
      if (
        first === undefined ||
        second === undefined ||
        first.flavour !== second.flavour ||
        first.scope !== second.scope ||
        first.id === second.id
      ) {
        continue;
      }
      const [left, right] = first.id < second.id ? [first, second] : [second, first];
      const trigram = trigramSimilarity(left.text, right.text);
      if (trigram >= NEAR_DUP.trigram) {
        pairs.push({ a: left.id, b: right.id, signal: 'trigram', score: trigram });
        continue;
      }
      const minhash = minhash13Jaccard(left.text, right.text, seeds);
      if (minhash >= NEAR_DUP.minhash13) {
        pairs.push({ a: left.id, b: right.id, signal: 'minhash', score: minhash });
        continue;
      }
      if (opts.semantic && left.embedding !== undefined && right.embedding !== undefined) {
        const cosine = cosineSimilarity(left.embedding, right.embedding);
        if (cosine >= NEAR_DUP.cosine) {
          pairs.push({ a: left.id, b: right.id, signal: 'cosine', score: cosine });
        }
      }
    }
  }
  return pairs.sort((x, y) =>
    x.a === y.a ? (x.b < y.b ? -1 : x.b > y.b ? 1 : 0) : x.a < y.a ? -1 : 1,
  );
}

export type MergeProposal = {
  readonly op: 'MERGE';
  readonly riskClass: 'C';
  readonly keepId: string;
  readonly mergeId: string;
  readonly signal: NearDuplicateSignal;
  readonly score: number;
};

/** Turns pairs the caller's verifier confirmed as equivalent into Class C merge proposals. */
export function toMergeProposals(
  confirmed: readonly NearDuplicatePair[],
): readonly MergeProposal[] {
  return confirmed.map((pair) => ({
    op: 'MERGE',
    riskClass: 'C',
    keepId: pair.a,
    mergeId: pair.b,
    signal: pair.signal,
    score: pair.score,
  }));
}
