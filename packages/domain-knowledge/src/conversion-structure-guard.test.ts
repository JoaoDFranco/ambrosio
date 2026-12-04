// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { checkConversion, structureCounts } from './conversion-structure-guard';

const headings = (count: number): string =>
  Array.from({ length: count }, (_, i) => `# Section ${i}\nbody text number ${i}`).join('\n');

describe('structureCounts', () => {
  it('counts markdown headings, speakers and time codes', () => {
    const counts = structureCounts(
      '# Title\n[00:01:02] Alice: hello\nBob: hi at 12:30',
      'markdown',
    );
    expect(counts.headings).toBe(1);
    expect(counts.speakers).toBe(2);
    expect(counts.timecodes).toBe(2);
  });

  it('counts html and setext headings in raw text', () => {
    const counts = structureCounts('<h1>One</h1>\n<h2>Two</h2>\nThree\n=====\n', 'raw');
    expect(counts.headings).toBe(3);
  });
});

describe('checkConversion', () => {
  it('passes when exactly 10% of headings are lost', () => {
    const raw = Array.from({ length: 100 }, (_, i) => `# H${i}`).join('\n');
    const converted = Array.from({ length: 90 }, (_, i) => `# H${i}`).join('\n');
    expect(checkConversion(raw, converted).ok).toBe(true);
  });

  it('fails when 11% of headings are lost', () => {
    const raw = Array.from({ length: 100 }, (_, i) => `# H${i}`).join('\n');
    const converted = Array.from({ length: 89 }, (_, i) => `# H${i}`).join('\n');
    const result = checkConversion(raw, converted);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
      expect(result.error.details?.['code']).toBe('source.conversion_failed');
    }
  });

  it('fails when 21% of the text length is lost', () => {
    const raw = 'a'.repeat(100);
    expect(checkConversion(raw, 'a'.repeat(79)).ok).toBe(false);
    expect(checkConversion(raw, 'a'.repeat(80)).ok).toBe(true);
  });

  it('fails when speaker turns or time codes vanish', () => {
    const raw = 'Alice: one\nBob: two\n00:01 start\n';
    expect(checkConversion(raw, 'one two start').ok).toBe(false);
  });

  it('does not check structure the raw text never had', () => {
    expect(checkConversion('plain prose only', 'plain prose only').ok).toBe(true);
    expect(checkConversion(headings(3), headings(3)).ok).toBe(true);
  });

  it('accepts identical text containing setext headings', () => {
    const text = 'Title\n=====\n\nBody text here.\n\nSub\n---\n\nMore body.\n';
    expect(structureCounts(text, 'markdown').headings).toBe(2);
    expect(checkConversion(text, text).ok).toBe(true);
  });

  it('ignores front matter when counting headings and speakers', () => {
    const text = '---\ntitle: Notes\nowner: Ann\n---\n# Real\nBody text.\n';
    const counts = structureCounts(text, 'markdown');
    expect(counts.headings).toBe(1);
    expect(counts.speakers).toBe(0);
    expect(checkConversion(text, text).ok).toBe(true);
  });
});
