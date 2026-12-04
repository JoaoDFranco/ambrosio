// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { estimateTokens, normaliseWhitespace, slugify, truncate } from './text';

describe('estimateTokens', () => {
  it('returns ceil(length/4) and 0 for empty text', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('x'.repeat(9))).toBe(3);
  });
});

describe('slugify', () => {
  it('strips diacritics, collapses separators and is idempotent', () => {
    expect(slugify('Café au Lait')).toBe('cafe-au-lait');
    expect(slugify('Hello---World!!')).toBe('hello-world');
    expect(slugify('***')).toBe('');

    const once = slugify('Foo Bar');
    expect(slugify(once)).toBe(once);
  });
});

describe('truncate', () => {
  it('keeps total length within max and never splits a surrogate pair', () => {
    expect(truncate('hello', 10)).toBe('hello');
    expect(truncate('hello world', 8)).toBe('hello w…');
    expect(truncate('hello world', 8).length).toBe(8);
    expect(truncate('hello world', 6)).toBe('hello…');

    expect(truncate('a😀bcd', 3)).toBe('a…');
  });

  it('rejects max shorter than ellipsis via invariant', () => {
    expect(() => truncate('abc', 0)).toThrow();
  });
});

describe('normaliseWhitespace', () => {
  it('collapses tabs, newlines and NBSP and trims', () => {
    expect(normaliseWhitespace('  a\tb\nc\u00A0d  ')).toBe('a b c d');
    expect(normaliseWhitespace('one   two')).toBe('one two');
  });
});
