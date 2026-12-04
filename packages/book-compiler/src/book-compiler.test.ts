// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';

import { BOOK_SHELVES } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { bookAstHash, normalizeBookAst, type Block, type BookAst, type Inline } from './book-ast';
import {
  BOOK_READER_CSP,
  BOOK_READER_SCRIPT,
  compileBookToHtml,
  parseHtmlToBook,
} from './html-renderer';
import { compileBookToMarkdown, parseMarkdownToBook } from './md-codec';

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Gen {
  private readonly rand: () => number;

  constructor(rand: () => number) {
    this.rand = rand;
  }

  int(max: number): number {
    return Math.floor(this.rand() * max);
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.int(items.length)];
    if (item === undefined) {
      throw new Error('empty pick');
    }
    return item;
  }

  word(): string {
    const alphabet = 'abcdefghij XYZ0123';
    const specials = [
      '*',
      '_',
      '`',
      ':',
      '<',
      '|',
      '[',
      ']',
      '&',
      '#',
      '>',
      '-',
      '+',
      '.',
      '!',
      '(',
      ')',
      '"',
      '\\',
      '~',
      '@',
      '$',
    ];
    let out = '';
    const length = 1 + this.int(8);
    for (let i = 0; i < length; i += 1) {
      out += this.int(4) === 0 ? this.pick(specials) : alphabet[this.int(alphabet.length)];
    }
    return out;
  }

  plain(): string {
    const text = this.word().replace(/\s+/g, ' ').trim();
    return text === '' ? 'w' : text;
  }

  token(): string {
    return `u${String(this.int(100))}-${this.pick(['a', 'b', 'c'])}`;
  }

  textInline(): Inline {
    return { kind: 'text', value: this.word() };
  }

  inline(depth: number): Inline {
    const roll = this.int(depth > 1 ? 4 : 8);
    switch (roll) {
      case 0:
      case 1:
      case 2:
      case 3:
        return this.textInline();
      case 4:
        return { kind: 'code', value: this.plain().replace(/`/g, 'q') };
      case 5:
        return { kind: 'cite', unitKey: this.token(), revision: this.int(9) };
      case 6:
        return {
          kind: this.pick(['emphasis', 'strong'] as const),
          children: [{ kind: 'text', value: this.pick(['alpha', 'b1', 'x y']) }],
        };
      default:
        return {
          kind: 'link',
          href: this.pick(['https://example.com/a', '/docs/page', '#anchor']),
          children: [{ kind: 'text', value: this.pick(['site', 'go there']) }],
        };
    }
  }

  run(): Inline[] {
    const out: Inline[] = [{ kind: 'text', value: this.pick(['Start ', 'Intro: ', 'a ']) }];
    const count = this.int(4);
    for (let i = 0; i < count; i += 1) {
      out.push(this.inline(1));
      out.push({ kind: 'text', value: this.pick([' ', ' and ', ', ']) });
    }
    out.push({ kind: 'text', value: this.pick(['end', 'more text', 'z']) });
    return out;
  }

  cell(): Inline[] {
    return [{ kind: 'text', value: this.plain().replace(/\\/g, 'b') }];
  }

  block(depth: number): Block {
    const roll = this.int(depth >= 2 ? 9 : 11);
    switch (roll) {
      case 0:
        return {
          kind: 'heading',
          depth: this.pick([2, 3, 4, 5, 6] as const),
          children: this.run(),
        };
      case 1:
      case 2:
        return { kind: 'paragraph', children: this.run() };
      case 3:
        return {
          kind: 'list',
          ordered: this.int(2) === 0,
          items: Array.from({ length: 1 + this.int(3) }, () => this.run()),
        };
      case 4: {
        const lines = Array.from({ length: 1 + this.int(3) }, () => 'x' + this.word());
        return {
          kind: 'code_block',
          lang: this.int(2) === 0 ? null : this.pick(['ts', 'sql', 'text']),
          value: lines.join('\n'),
        };
      }
      case 5: {
        const width = 1 + this.int(3);
        return {
          kind: 'table',
          header: Array.from({ length: width }, () => this.cell()),
          rows: Array.from({ length: this.int(3) }, () =>
            Array.from({ length: width }, () => this.cell()),
          ),
        };
      }
      case 6:
        return {
          kind: 'claim_cite',
          unitKey: this.token(),
          revision: this.int(9),
          quote: this.word() + '"' + this.word(),
        };
      case 7:
        return {
          kind: 'qa_thread',
          anchor: this.word(),
          entries: Array.from({ length: this.int(3) }, () => ({
            author: this.pick(['owner', 'agent'] as const),
            text: this.plain(),
          })),
        };
      case 8:
        return {
          kind: 'quiz_card',
          prompt: this.plain(),
          answer: this.plain(),
          cardRef: this.int(2) === 0 ? null : this.token(),
        };
      case 9:
        return {
          kind: 'callout',
          tone: this.pick(['note', 'warning', 'tip'] as const),
          title: this.word(),
          children: Array.from({ length: this.int(3) }, () => this.block(depth + 1)),
        };
      default:
        return {
          kind: 'tier_block',
          tier: this.pick(['T1', 'T2', 'T3'] as const),
          children: Array.from({ length: this.int(3) }, () => this.block(depth + 1)),
        };
    }
  }

  book(chapters: number): BookAst {
    return {
      kind: 'book',
      frontmatter: {
        slug: `book-${String(this.int(1000))}`,
        title: this.word(),
        shelf: this.pick(BOOK_SHELVES),
        collections: [this.plain()],
        tags: ['topic:a', 'plain'],
        book_kind: this.pick([
          'study',
          'reference',
          'transfer',
          'runbook',
          'rubric',
          'spec',
        ] as const),
        current_rev: this.int(20),
      },
      children: Array.from({ length: chapters }, () => ({
        kind: 'chapter' as const,
        title: this.plain(),
        children: Array.from({ length: this.int(5) }, () => this.block(0)),
      })),
    };
  }
}

function sample(): BookAst {
  return {
    kind: 'book',
    frontmatter: {
      slug: 'sample',
      title: 'Sample',
      shelf: 'Study & Mastery',
      collections: ['core'],
      tags: ['topic:one'],
      book_kind: 'study',
      current_rev: 1,
    },
    children: [
      {
        kind: 'chapter',
        title: 'One',
        children: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'hello' }] }],
      },
    ],
  };
}

function unwrap<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: { readonly message: string } },
): T {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('book compiler round trips', () => {
  it('preserves the normalised hash through Markdown for 1000 seeded books', () => {
    const gen = new Gen(prng(516));
    for (let i = 0; i < 1000; i += 1) {
      const ast = gen.book(1 + gen.int(2));
      const md = compileBookToMarkdown(ast);
      const parsed = parseMarkdownToBook(md);
      if (!parsed.ok) {
        throw new Error(`case ${String(i)}: ${parsed.error.message}\n${md}`);
      }
      if (bookAstHash(parsed.value) !== bookAstHash(ast)) {
        throw new Error(`case ${String(i)} differs\n${md}`);
      }
    }
  });

  it('preserves the normalised hash through HTML then Markdown for 1000 seeded books', () => {
    const gen = new Gen(prng(1024));
    for (let i = 0; i < 1000; i += 1) {
      const ast = gen.book(1 + gen.int(2));
      const html = compileBookToHtml(ast, { exportedAt: '2026-01-01T00:00:00Z' });
      const fromHtml = parseHtmlToBook(html);
      if (!fromHtml.ok) {
        throw new Error(`case ${String(i)}: ${fromHtml.error.message}\n${html}`);
      }
      const fromMd = parseMarkdownToBook(compileBookToMarkdown(fromHtml.value));
      if (!fromMd.ok) {
        throw new Error(`case ${String(i)}: ${fromMd.error.message}`);
      }
      expect(bookAstHash(fromMd.value)).toBe(bookAstHash(ast));
    }
  });

  it('keeps the normalised tree identical under canonical comparison', () => {
    const gen = new Gen(prng(7));
    const ast = gen.book(3);
    expect(unwrap(parseMarkdownToBook(compileBookToMarkdown(ast)))).toEqual(normalizeBookAst(ast));
  });

  it('keeps withdrawn-support markers as plain text across the round trip', () => {
    const ast: BookAst = {
      ...sample(),
      children: [
        {
          kind: 'chapter',
          title: 'Support',
          children: [
            {
              kind: 'paragraph',
              children: [{ kind: 'text', value: '[withdrawn support: unit-1@r2]' }],
            },
          ],
        },
      ],
    };
    const parsed = unwrap(parseMarkdownToBook(compileBookToMarkdown(ast)));
    expect(bookAstHash(parsed)).toBe(bookAstHash(ast));
  });

  it('compiles a 50-chapter book to Markdown and HTML in under 25 ms at the median', () => {
    const gen = new Gen(prng(50));
    const ast = gen.book(50);
    const run = (): number => {
      const start = performance.now();
      compileBookToMarkdown(ast);
      compileBookToHtml(ast, { exportedAt: '2026-01-01T00:00:00Z' });
      return performance.now() - start;
    };
    for (let i = 0; i < 30; i += 1) {
      run();
    }
    const times = Array.from({ length: 20 }, run).sort((a, b) => a - b);
    expect(times[10]).toBeLessThan(25);
  });
});

describe('markdown import rejections', () => {
  const head = compileBookToMarkdown({ ...sample(), children: [] }).trimEnd();

  it('rejects raw HTML in Markdown', () => {
    const result = parseMarkdownToBook(`${head}\n\n# One\n\n<div>raw</div>\n`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toBe('raw HTML is not allowed in books');
    }
  });

  it('rejects inline raw HTML in Markdown', () => {
    expect(parseMarkdownToBook(`${head}\n\n# One\n\nhello <b>bold</b>\n`).ok).toBe(false);
  });

  it('rejects an unknown directive', () => {
    const result = parseMarkdownToBook(`${head}\n\n# One\n\n:::mystery{a="b"}\ntext\n:::\n`);
    expect(result.ok).toBe(false);
  });

  it('rejects a frontmatter shelf outside the closed list', () => {
    const md = compileBookToMarkdown(sample()).replace('Study & Mastery', 'Nowhere');
    const result = parseMarkdownToBook(md);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.message).toContain('shelf');
    }
  });

  it('rejects an unknown frontmatter key and a missing key by name', () => {
    const unknownKey = compileBookToMarkdown(sample()).replace('slug:', 'extra: 1\nslug:');
    const missing = compileBookToMarkdown(sample()).replace(/tags: .*\n/, '');
    const a = parseMarkdownToBook(unknownKey);
    const b = parseMarkdownToBook(missing);
    expect(!a.ok && a.error.message).toContain('extra');
    expect(!b.ok && b.error.message).toContain('tags');
  });
});

describe('html rendering safety', () => {
  const options = { exportedAt: '2026-01-01T00:00:00Z' };

  it('escapes script markup that appears in text', () => {
    const ast = sample();
    const hostile: BookAst = {
      ...ast,
      children: [
        {
          kind: 'chapter',
          title: '<script>alert(1)</script>',
          children: [
            { kind: 'paragraph', children: [{ kind: 'text', value: '<script>alert(1)</script>' }] },
          ],
        },
      ],
    };
    const html = compileBookToHtml(hostile, options);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('renders a javascript link as plain text', () => {
    const ast: BookAst = {
      ...sample(),
      children: [
        {
          kind: 'chapter',
          title: 'Links',
          children: [
            {
              kind: 'paragraph',
              children: [
                {
                  kind: 'link',
                  href: 'java\tscript:alert(1)',
                  children: [{ kind: 'text', value: 'click' }],
                },
              ],
            },
          ],
        },
      ],
    };
    const html = compileBookToHtml(ast, options);
    expect(html).not.toContain('javascript');
    expect(html).not.toContain('<a ');
    expect(html).toContain('click');
  });

  it('pins the reader script hash in the content security policy', () => {
    const digest = createHash('sha256').update(BOOK_READER_SCRIPT).digest('base64');
    expect(BOOK_READER_CSP).toContain(`script-src 'sha256-${digest}'`);
    expect(BOOK_READER_CSP).toContain("default-src 'none'");
    expect(BOOK_READER_CSP).toContain("connect-src 'none'");
  });

  it('emits no external URL in src or href attributes besides allowed links', () => {
    const gen = new Gen(prng(99));
    const html = compileBookToHtml(gen.book(5), options);
    const urls = [...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((match) => match[1] ?? '');
    for (const url of urls) {
      expect(['https://example.com/a', '/docs/page', '#anchor']).toContain(url);
    }
    expect(html).not.toMatch(/<(?:img|iframe|link|object|embed)\b/);
  });

  it('drops scripts, handlers and unknown attributes when importing HTML', () => {
    const html = `<main><h1>Chapter</h1><p onclick="x()" style="color:red">hi<script>alert(1)</script><a href="javascript:alert(1)">bad</a></p></main>`;
    const result = parseHtmlToBook(html, { frontmatter: sample().frontmatter });
    const ast = unwrap(result);
    expect(JSON.stringify(ast)).not.toContain('alert');
    expect(JSON.stringify(ast)).not.toContain('javascript');
    expect(ast.children[0]?.title).toBe('Chapter');
  });

  it('requires frontmatter for plain HTML without a supplied value', () => {
    expect(parseHtmlToBook('<h1>Only</h1><p>x</p>').ok).toBe(false);
  });
});
