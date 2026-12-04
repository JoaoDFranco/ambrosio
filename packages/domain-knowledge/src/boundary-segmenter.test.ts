// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { segmentBoundaries } from './boundary-segmenter';

describe('segmentBoundaries', () => {
  it('keeps a small document in one segment with offsets and tokens', () => {
    const text = '# Title\n\nShort body.\n';
    const [only, ...rest] = segmentBoundaries({ text, kind: 'prose' });
    expect(rest).toHaveLength(0);
    expect(only?.startOffset).toBe(0);
    expect(only?.endOffset).toBe(text.length);
    expect(only?.tokens).toBe(Math.ceil(text.length / 4));
    expect(only?.headingPath).toEqual(['Title']);
  });

  it('returns nothing for blank text', () => {
    expect(segmentBoundaries({ text: '  \n', kind: 'prose' })).toEqual([]);
  });

  it('prefers a heading over blank lines and sentences when splitting', () => {
    const a = `${'Alpha sentence here. '.repeat(10)}\n\n${'Beta sentence here. '.repeat(10)}\n`;
    const text = `${a}# Second\n${'Gamma sentence here. '.repeat(10)}`;
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 120 });
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.some((s) => s.startOffset === text.indexOf('# Second'))).toBe(true);
    const second = segments.find((s) => s.startOffset === text.indexOf('# Second'));
    expect(second?.headingPath).toEqual(['Second']);
    expect(second?.startLine).toBe(text.slice(0, text.indexOf('# Second')).split('\n').length);
  });

  it('falls back to a blank line when there is no heading', () => {
    const text = `${'One sentence. '.repeat(10)}\n\n${'Two sentence. '.repeat(10)}`;
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 50 });
    expect(segments[1]?.startOffset).toBe(text.indexOf('Two sentence.'));
  });

  it('falls back to a sentence end when there is no blank line', () => {
    const text = 'First sentence is here. Second sentence is here. Third sentence is here.';
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 14 });
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments.slice(0, -1)) {
      expect(segment.text.trimEnd().endsWith('.')).toBe(true);
    }
  });

  it('splits on a speaker turn before a blank line', () => {
    const text = `Alice: ${'hello '.repeat(20)}\nBob: ${'reply '.repeat(20)}`;
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 40 });
    expect(segments[1]?.startOffset).toBe(text.indexOf('Bob:'));
  });

  it('covers the whole text without gaps or overlap and respects the budget', () => {
    const text = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} says things.`).join(
      ' ',
    );
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 100 });
    expect(segments.map((s) => s.text).join('')).toBe(text);
    for (const s of segments) {
      expect(s.tokens).toBeLessThanOrEqual(100);
    }
  });

  it('splits code only at the supplied symbol boundaries', () => {
    const a = 'function a() {\n  return 1;\n}\n';
    const b = 'function b() {\n  return 2;\n}\n';
    const text = `${a}${b}`;
    const blocks = [
      { start: 0, end: a.length },
      { start: a.length, end: text.length },
    ];
    const segments = segmentBoundaries(
      { text, kind: 'code', codeBlocks: blocks },
      { maxTokens: 8 },
    );
    expect(segments.map((s) => s.text)).toEqual([a, b]);
  });

  it('never splits one oversized symbol', () => {
    const text = `function big() {\n${'  work();\n'.repeat(100)}}\n`;
    const segments = segmentBoundaries(
      { text, kind: 'code', codeBlocks: [{ start: 0, end: text.length }] },
      { maxTokens: 50 },
    );
    expect(segments).toHaveLength(1);
  });

  it('splits two sections under budget at the heading with the right heading paths', () => {
    const text = '# One\nFirst body.\n# Two\nSecond body.\n';
    const segments = segmentBoundaries({ text, kind: 'prose' });
    expect(segments).toHaveLength(2);
    expect(segments.map((s) => s.headingPath)).toEqual([['One'], ['Two']]);
    expect(segments[1]?.startOffset).toBe(text.indexOf('# Two'));
  });

  it('falls through to the next level when the only heading lies beyond the budget', () => {
    const head = 'Alpha sentence here. '.repeat(10);
    const text = `${head}\n\n${'Beta sentence here. '.repeat(10)}\n\n# Late\n${'Gamma. '.repeat(120)}`;
    const segments = segmentBoundaries({ text, kind: 'prose' }, { maxTokens: 100 });
    for (const segment of segments.slice(0, 2)) {
      expect(segment.tokens).toBeLessThanOrEqual(100);
    }
    expect(segments[0]?.endOffset).toBe(text.indexOf('Beta'));
  });
});
