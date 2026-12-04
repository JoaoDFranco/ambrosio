// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { RRF_V2, blendRerank, fuseV2 } from './rrf-and-rerank-v2';

describe('fuseV2', () => {
  it('weighs primary-query lists double', () => {
    const fused = fuseV2([
      { channel: 'lexical', primary: true, ids: ['x', 'a', 'b', 'c'] },
      { channel: 'vector', primary: false, ids: ['y', 'a', 'b', 'c'] },
    ]);
    const c = fused.find((f) => f.id === 'c');
    expect(c?.fusedScore).toBeCloseTo(2 / (60 + 4) + 1 / (60 + 4));
  });

  it('adds one rank-1 bonus per id however many lists place it first', () => {
    const fused = fuseV2([
      { channel: 'lexical', primary: false, ids: ['a'] },
      { channel: 'vector', primary: false, ids: ['a'] },
    ]);
    expect(fused[0]?.fusedScore).toBeCloseTo(2 / 61 + RRF_V2.rank1Bonus);
  });

  it('adds the smaller bonus for rank two or three only', () => {
    const fused = fuseV2([{ channel: 'lexical', primary: false, ids: ['a', 'b', 'c', 'd'] }]);
    const score = (id: string): number => fused.find((f) => f.id === id)?.fusedScore ?? 0;
    expect(score('b')).toBeCloseTo(1 / 62 + 0.02);
    expect(score('c')).toBeCloseTo(1 / 63 + 0.02);
    expect(score('d')).toBeCloseTo(1 / 64);
  });

  it('gives a structural rank-1 candidate the top bonus', () => {
    const fused = fuseV2([
      { channel: 'lexical', primary: false, ids: ['a', 'b', 'c', 'd', 'e'] },
      { channel: 'structural', primary: false, ids: ['e'] },
    ]);
    expect(fused.find((f) => f.id === 'e')?.ranks).toEqual({ lexical: 5, structural: 1 });
    expect(fused.find((f) => f.id === 'e')?.fusedScore).toBeCloseTo(1 / 65 + 1 / 61 + 0.05);
  });

  it('breaks ties by id ascending', () => {
    const fused = fuseV2([
      { channel: 'lexical', primary: false, ids: ['b'] },
      { channel: 'vector', primary: false, ids: ['a'] },
    ]);
    expect(fused.map((f) => f.id)).toEqual(['a', 'b']);
  });
});

function ladder(count: number): { id: string; fusedScore: number }[] {
  return Array.from({ length: count }, (_, i) => ({ id: `u${i + 1}`, fusedScore: 1 - i * 0.01 }));
}

describe('blendRerank', () => {
  it('leaves the order untouched without rerank scores', () => {
    const out = blendRerank(ladder(3), null);
    expect(out.map((o) => o.id)).toEqual(['u1', 'u2', 'u3']);
    expect(out.every((o) => o.rerankScore === null)).toBe(true);
  });

  it('keeps the top fused candidate first when its rerank score is low', () => {
    const out = blendRerank(ladder(3), { u1: 0, u2: 0.2, u3: 0.1 });
    expect(out[0]?.id).toBe('u1');
  });

  it('lets a strong rerank score lift a lower-ranked candidate in the deep band', () => {
    const fused = ladder(12);
    const scores: Record<string, number> = {};
    for (const f of fused) {
      scores[f.id] = 0;
    }
    scores['u12'] = 1;
    const out = blendRerank(fused, scores);
    expect(out.findIndex((o) => o.id === 'u12')).toBeLessThan(11);
  });

  it('switches weights at ranks 3 to 4 and 10 to 11', () => {
    const fused = ladder(11);
    const scores: Record<string, number> = {};
    fused.forEach((f, i) => {
      scores[f.id] = i === 2 || i === 3 || i === 9 || i === 10 ? 1 : 0;
    });
    const out = blendRerank(fused, scores);
    const final = (id: string): number => out.find((o) => o.id === id)?.finalScore ?? 0;
    expect(final('u3')).toBeCloseTo(0.75 * 0.8 + 0.25);
    expect(final('u4')).toBeCloseTo(0.6 * 0.7 + 0.4);
    expect(final('u10')).toBeCloseTo(0.6 * 0.1 + 0.4);
    expect(final('u11')).toBeCloseTo(0.4 * 0 + 0.6);
  });

  it('treats equal scores as fully normalised', () => {
    const out = blendRerank(ladder(2), { u1: 0.5, u2: 0.5 });
    expect(out[0]?.finalScore).toBeCloseTo(0.75 + 0.25);
  });
});
