// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { adfToMarkdown } from './adf-to-markdown';
import { markdownToAdf } from './markdown-to-adf';

describe('adfToMarkdown', () => {
  it('renders headings, marks, links and lists', () => {
    const doc = {
      version: 1,
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'bold', marks: [{ type: 'strong' }] },
            { type: 'text', text: ' and ' },
            {
              type: 'text',
              text: 'site',
              marks: [{ type: 'link', attrs: { href: 'https://example.atlassian.invalid' } }],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
      ],
    };
    expect(adfToMarkdown(doc)).toBe(
      '## Goal\n\n**bold** and [site](https://example.atlassian.invalid)\n\n- one\n- two',
    );
  });

  it('renders code blocks and checked task items', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const a = 1;' }],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { state: 'DONE' },
              content: [{ type: 'text', text: 'ship' }],
            },
          ],
        },
      ],
    };
    expect(adfToMarkdown(doc)).toBe('```ts\nconst a = 1;\n```\n\n- [x] ship');
  });

  it('keeps only links with an allowed scheme and escapes markup in text and urls', () => {
    const link = (text: string, href: string): object => ({
      type: 'text',
      text,
      marks: [{ type: 'link', attrs: { href } }],
    });
    const doc = {
      version: 1,
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            link('bad', 'javascript:alert(1)'),
            { type: 'text', text: ' ' },
            link('ok', 'https://example.invalid/a_(b)'),
            { type: 'text', text: ' <b>raw</b> & more' },
            { type: 'inlineCard', attrs: { url: 'data:text/html,x' } },
            { type: 'inlineCard', attrs: { url: 'https://example.invalid/x>y' } },
          ],
        },
      ],
    };
    expect(adfToMarkdown(doc)).toBe(
      'bad [ok](https://example.invalid/a_%28b%29) \\<b>raw\\</b> \\& more<https://example.invalid/x%3Ey>',
    );
  });

  it('returns an empty string for a value that is not a document', () => {
    expect(adfToMarkdown(null)).toBe('');
    expect(adfToMarkdown('plain')).toBe('');
  });

  it('round-trips simple Markdown through the converter pair', () => {
    const md = '# Title\n\nSome *emphasis* and `code`.\n\n1. first\n2. second';
    const adf = markdownToAdf(md);
    expect(adf.ok).toBe(true);
    if (adf.ok) {
      expect(adfToMarkdown(adf.value)).toBe(md);
    }
  });
});
