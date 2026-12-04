// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  LEAKAGE_THRESHOLD,
  MINHASH_COEFFICIENTS,
  MINHASH_MODULUS,
  MINHASH_PERMUTATIONS,
  detectQuestionLeakage,
  estimateJaccard,
  fnv1a32,
  minhashSignature,
  permutedHash,
  textSimilarity,
  wordShingles,
} from './minhash-leakage';

function words(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

describe('minhash leakage filter', () => {
  it('estimates 1.0 for identical text and 0.0 for disjoint text', () => {
    const text = words('alpha', 60).join(' ');
    expect(textSimilarity(text, text)).toBe(1);
    expect(textSimilarity(text, words('omega', 60).join(' '))).toBe(0);
  });

  it('flags a close paraphrase whose true shingle overlap is about 0.87', () => {
    const original = words('term', 100);
    const paraphrase = [...original];
    paraphrase[94] = 'different';
    const similarity = textSimilarity(original.join(' '), paraphrase.join(' '));
    expect(similarity).toBeGreaterThanOrEqual(LEAKAGE_THRESHOLD);
    const [verdict] = detectQuestionLeakage(
      [{ id: 'q1', question: paraphrase.join(' ') }],
      [{ ref: 'span-1', text: original.join(' ') }],
    );
    expect(verdict).toMatchObject({ questionId: 'q1', leaked: true, matchedRef: 'span-1' });
  });

  it('does not flag a rewrite whose true shingle overlap is about 0.45', () => {
    const original = words('term', 100);
    const rewrite = [...original];
    for (const position of [12, 29, 93]) {
      rewrite[position] = `changed${position}`;
    }
    const similarity = textSimilarity(original.join(' '), rewrite.join(' '));
    expect(similarity).toBeLessThan(LEAKAGE_THRESHOLD);
    expect(similarity).toBeGreaterThan(0);
    const [verdict] = detectQuestionLeakage(
      [{ id: 'q1', question: rewrite.join(' ') }],
      [{ ref: 'span-1', text: original.join(' ') }],
    );
    expect(verdict?.leaked).toBe(false);
  });

  it('produces the same signature for the same text on every call', () => {
    const text = words('stable', 30).join(' ');
    expect(minhashSignature(text)).toEqual(minhashSignature(text));
    expect(minhashSignature(text)?.length).toBe(MINHASH_PERMUTATIONS);
  });

  it('normalises case and whitespace before shingling', () => {
    expect(textSimilarity('Alpha   Beta\nGamma', 'alpha beta gamma')).toBe(1);
  });

  it('compares a text shorter than thirteen words as a single shingle', () => {
    expect(wordShingles('one two three').size).toBe(1);
    expect(textSimilarity('one two three', 'one two three')).toBe(1);
    expect(textSimilarity('one two three', 'one two four')).toBe(0);
  });

  it('has no shingles for an empty text and never reports it as leaked', () => {
    expect(wordShingles('   ').size).toBe(0);
    expect(minhashSignature('')).toBeNull();
    expect(estimateJaccard(null, minhashSignature('a b c'))).toBe(0);
    expect(textSimilarity('', 'a b c')).toBe(0);
  });

  it('reports the best matching corpus text for each question', () => {
    const near = words('near', 40).join(' ');
    const far = words('far', 40).join(' ');
    const results = detectQuestionLeakage(
      [
        { id: 'a', question: near },
        { id: 'b', question: words('unrelated', 40).join(' ') },
      ],
      [
        { ref: 'far', text: far },
        { ref: 'near', text: near },
      ],
    );
    expect(results[0]).toMatchObject({ leaked: true, matchedRef: 'near', maxSimilarity: 1 });
    expect(results[1]).toMatchObject({ leaked: false, matchedRef: null, maxSimilarity: 0 });
  });

  it('uses 128 permutation coefficients inside the modulus', () => {
    expect(MINHASH_COEFFICIENTS).toHaveLength(MINHASH_PERMUTATIONS);
    for (const [a, b] of MINHASH_COEFFICIENTS) {
      expect(a).toBeGreaterThanOrEqual(1);
      expect(a).toBeLessThan(MINHASH_MODULUS);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(MINHASH_MODULUS);
    }
  });

  it('computes permuted hashes exactly, without floating-point loss', () => {
    const a = 4_294_967_290;
    const x = 4_294_967_295;
    const expected = Number((BigInt(a) * BigInt(x) + 7n) % BigInt(MINHASH_MODULUS));
    expect(permutedHash([a, 7], x)).toBe(expected);
  });

  it('hashes with 32-bit FNV-1a', () => {
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
  });
});
