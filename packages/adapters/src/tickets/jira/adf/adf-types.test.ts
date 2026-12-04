// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  createAdfDoc,
  isAllowedLinkHref,
  isNonEmptyAdfText,
  normalizeMarksForText,
  type AdfTopLevelBlockNode,
} from './adf-types';

describe('adf-types helpers', () => {
  it('builds a version 1 doc wrapper', () => {
    const paragraph: AdfTopLevelBlockNode = {
      type: 'paragraph',
      content: [{ type: 'text', text: 'hello' }],
    };
    const doc = createAdfDoc([paragraph]);
    expect(doc).toEqual({
      version: 1,
      type: 'doc',
      content: [paragraph],
    });
  });

  it('allows only http, https, and mailto hrefs', () => {
    expect(isAllowedLinkHref('https://example.com/path')).toBe(true);
    expect(isAllowedLinkHref('mailto:team@example.com')).toBe(true);
    expect(isAllowedLinkHref('javascript:alert(1)')).toBe(false);
    expect(isAllowedLinkHref('not-a-url')).toBe(false);
  });

  it('keeps code marks exclusive except for link marks', () => {
    const marks = normalizeMarksForText([
      { type: 'strong' },
      { type: 'code' },
      { type: 'link', attrs: { href: 'https://example.com' } },
    ]);
    expect(marks).toEqual([
      { type: 'code' },
      { type: 'link', attrs: { href: 'https://example.com' } },
    ]);
  });

  it('treats empty ADF text as invalid', () => {
    expect(isNonEmptyAdfText('')).toBe(false);
    expect(isNonEmptyAdfText('x')).toBe(true);
  });
});
