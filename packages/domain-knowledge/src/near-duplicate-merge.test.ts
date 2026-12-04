// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MINHASH_SEEDS,
  NEAR_DUP,
  findNearDuplicatePairs,
  minhash13Jaccard,
  toMergeProposals,
  trigramSimilarity,
} from './near-duplicate-merge';

const unit = (
  id: string,
  text: string,
  extra: Partial<{ flavour: string; scope: string; embedding: number[] }> = {},
) => ({
  id,
  flavour: 'concept',
  scope: 'acme',
  text,
  ...extra,
});

const longText = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');

describe('near duplicate detection', () => {
  it('scores identical text as one and unrelated text as low for trigrams', () => {
    expect(trigramSimilarity('Hello World', 'hello   world')).toBe(1);
    expect(trigramSimilarity('abcdef', 'uvwxyz')).toBe(0);
  });

  it('flags trigram pairs at the threshold and not below', () => {
    const a = unit('a', 'abcdefghij');
    const near = unit('b', 'abcdefghik');
    const far = unit('c', 'abcdexyzuv');
    expect(trigramSimilarity(a.text, near.text)).toBeGreaterThanOrEqual(0.6);
    expect(trigramSimilarity(a.text, far.text)).toBeLessThan(0.6);
    expect(findNearDuplicatePairs([a, near], { semantic: false })[0]?.signal).toBe('trigram');
    expect(findNearDuplicatePairs([a, far], { semantic: false })).toEqual([]);
    expect(trigramSimilarity(a.text, near.text)).toBeGreaterThanOrEqual(NEAR_DUP.trigram);
    expect(trigramSimilarity('aaaaaa', 'zzzzzz')).toBeLessThan(NEAR_DUP.trigram);
  });

  it('is deterministic for minhash and responds to a changed shingle set', () => {
    expect(minhash13Jaccard(longText, longText, DEFAULT_MINHASH_SEEDS)).toBe(1);
    const shifted = `extra ${longText}`;
    const score = minhash13Jaccard(longText, shifted, DEFAULT_MINHASH_SEEDS);
    expect(score).toBeGreaterThan(0.8);
    expect(minhash13Jaccard(longText, 'entirely different words here', DEFAULT_MINHASH_SEEDS)).toBe(
      0,
    );
    expect(minhash13Jaccard(longText, longText, [])).toBe(0);
  });

  it('uses embeddings only when semantic detection is on, at the cosine threshold', () => {
    const a = unit('a', 'alpha beta gamma delta', { embedding: [1, 0] });
    const above = unit('b', 'completely other words', { embedding: [0.95, 0.1] });
    const below = unit('c', 'completely other words', { embedding: [0.8, 0.6] });
    expect(findNearDuplicatePairs([a, above], { semantic: false })).toEqual([]);
    expect(findNearDuplicatePairs([a, above], { semantic: true })[0]?.signal).toBe('cosine');
    expect(findNearDuplicatePairs([a, below], { semantic: true })).toEqual([]);
    const on = unit('x', 'other', { embedding: [0.9, Math.sqrt(1 - 0.9 * 0.9)] });
    const off = unit('y', 'other', { embedding: [0.899, Math.sqrt(1 - 0.899 * 0.899)] });
    expect(findNearDuplicatePairs([a, on], { semantic: true })).toHaveLength(1);
    expect(findNearDuplicatePairs([a, off], { semantic: true })).toHaveLength(0);
  });

  it('honours the minhash threshold in detection and standalone scoring', () => {
    const nearBody = longText.slice(0, -8);
    const nearScore = minhash13Jaccard(longText, nearBody, DEFAULT_MINHASH_SEEDS);
    expect(nearScore).toBeGreaterThanOrEqual(NEAR_DUP.minhash13);
    const pair = findNearDuplicatePairs(
      [unit('a', longText), unit('b', nearBody)],
      { semantic: false },
    )[0];
    expect(pair?.signal === 'minhash' || pair?.signal === 'trigram').toBe(true);
    expect(
      minhash13Jaccard(longText, 'unrelated prose without shared shingles', DEFAULT_MINHASH_SEEDS),
    ).toBeLessThan(NEAR_DUP.minhash13);
  });

  it('never pairs units across flavour or scope and reports each pair once with sorted ids', () => {
    const text = 'The same sentence appears twice here.';
    const pairs = findNearDuplicatePairs(
      [
        unit('z', text),
        unit('a', text),
        unit('m', text, { flavour: 'other' }),
        unit('n', text, { scope: 'elsewhere' }),
      ],
      { semantic: false },
    );
    expect(pairs.map((p) => [p.a, p.b])).toEqual([['a', 'z']]);
  });

  it('turns confirmed pairs into Class C merge proposals', () => {
    const [proposal] = toMergeProposals([{ a: 'a', b: 'b', signal: 'trigram', score: 0.9 }]);
    expect(proposal).toMatchObject({ op: 'MERGE', riskClass: 'C', keepId: 'a', mergeId: 'b' });
  });
});
