// SPDX-License-Identifier: Apache-2.0
// Sandbox-safe HTML renderer and sanitised HTML importer for BookAst.

import { appError, canonicalJson, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import rehypeParse from 'rehype-parse';
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';
import { unified } from 'unified';

import {
  validateBookAst,
  type Block,
  type BookAst,
  type BookFrontmatter,
  type Chapter,
  type Inline,
} from './book-ast';

/** Inline script that toggles quiz answers; original, network-free and free of dynamic evaluation. */
export const BOOK_READER_SCRIPT =
  '(function(){document.querySelectorAll("[data-check-toggle]").forEach(function(button){button.addEventListener("click",function(){var card=button.parentElement;var answer=card.querySelector("[data-book-answer]");if(answer){answer.hidden=false;}button.hidden=true;});});})();';

/** Content-Security-Policy mirroring the explainer export directive set with this script hash. */
export const BOOK_READER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-hlP1/xSuJ/YdAO1Tp8BpPbEz/mPjyQtVXFdpOhlyRsk='; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

export type BookHtmlOptions = { readonly exportedAt: string };
export type BookHtmlImportOptions = { readonly frontmatter?: BookFrontmatter };

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(href: string): boolean {
  const compact = [...href]
    .filter(
      (ch) => ch.charCodeAt(0) > 0x20 && !(ch.charCodeAt(0) >= 0x7f && ch.charCodeAt(0) <= 0x9f),
    )
    .join('');
  if (compact.startsWith('#')) {
    return true;
  }
  if (compact.startsWith('//')) {
    return false;
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  if (scheme === null) {
    return true;
  }
  const name = (scheme[1] ?? '').toLowerCase();
  return name === 'http' || name === 'https';
}

function renderInline(inline: Inline): string {
  switch (inline.kind) {
    case 'text':
      return escapeHtml(inline.value);
    case 'code':
      return `<code>${escapeHtml(inline.value)}</code>`;
    case 'emphasis':
      return `<em>${renderRun(inline.children)}</em>`;
    case 'strong':
      return `<strong>${renderRun(inline.children)}</strong>`;
    case 'link':
      return safeHref(inline.href)
        ? `<a href="${escapeHtml(inline.href)}">${renderRun(inline.children)}</a>`
        : renderRun(inline.children);
    case 'cite':
      return renderCite(inline.unitKey, inline.revision);
  }
}

function renderCite(unitKey: string, revision: number): string {
  return `<span class="cite" data-unit="${escapeHtml(unitKey)}" data-rev="${String(revision)}">${escapeHtml(unitKey)}@r${String(revision)}</span>`;
}

function renderRun(run: readonly Inline[]): string {
  return run.map(renderInline).join('');
}

function renderBlock(block: Block): string {
  switch (block.kind) {
    case 'heading':
      return `<h${String(block.depth)} data-book-node="heading">${renderRun(block.children)}</h${String(block.depth)}>`;
    case 'paragraph':
      return `<p data-book-node="paragraph">${renderRun(block.children)}</p>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const items = block.items.map((item) => `<li>${renderRun(item)}</li>`).join('');
      return `<${tag} data-book-node="list">${items}</${tag}>`;
    }
    case 'code_block': {
      const lang = block.lang === null ? '' : ` data-lang="${escapeHtml(block.lang)}"`;
      return `<pre data-book-node="code_block"${lang}><code>${escapeHtml(block.value)}</code></pre>`;
    }
    case 'table': {
      const head = block.header.map((cell) => `<th>${renderRun(cell)}</th>`).join('');
      const rows = block.rows
        .map((row) => `<tr>${row.map((cell) => `<td>${renderRun(cell)}</td>`).join('')}</tr>`)
        .join('');
      return `<table data-book-node="table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
    }
    case 'callout':
      return `<details data-book-node="callout" data-tone="${block.tone}" open><summary>${escapeHtml(block.title)}</summary>${renderBlocks(block.children)}</details>`;
    case 'claim_cite':
      return `<blockquote data-book-node="claim_cite" data-unit="${escapeHtml(block.unitKey)}" data-rev="${String(block.revision)}"><span data-book-quote="true">${escapeHtml(block.quote)}</span> ${renderCite(block.unitKey, block.revision)}</blockquote>`;
    case 'qa_thread': {
      const entries = block.entries
        .map((entry) => `<p data-author="${entry.author}">${escapeHtml(entry.text)}</p>`)
        .join('');
      return `<aside data-book-node="qa_thread" data-anchor="${escapeHtml(block.anchor)}">${entries}</aside>`;
    }
    case 'quiz_card': {
      const card = block.cardRef === null ? '' : ` data-card="${escapeHtml(block.cardRef)}"`;
      return `<div data-book-node="quiz_card"${card}><p data-book-prompt="true">${escapeHtml(block.prompt)}</p><button type="button" data-check-toggle="true">Show answer</button><p data-book-answer="true" hidden>${escapeHtml(block.answer)}</p></div>`;
    }
    case 'tier_block':
      return `<section data-book-node="tier_block" data-tier="${block.tier}">${renderBlocks(block.children)}</section>`;
  }
}

function renderBlocks(blocks: readonly Block[]): string {
  return blocks.map(renderBlock).join('');
}

function renderChapter(chapter: Chapter): string {
  return `<section data-book-node="chapter"><h1 data-book-title="true">${escapeHtml(chapter.title)}</h1>${renderBlocks(chapter.children)}</section>`;
}

function renderStyles(): string {
  return [
    ':root{--book-bg:#fbfaf7;--book-fg:#1f2328;--book-muted:#5b6470;--book-accent:#1f5f8b;--book-border:#d6d3cc;--book-code-bg:#f0eee8;--book-note:#e8f1f8;--book-warning:#fbeee0;--book-tip:#e7f4ea;--book-radius:6px;--book-gap:1rem;}',
    'body{margin:0;background:var(--book-bg);color:var(--book-fg);font:16px/1.6 system-ui,sans-serif;}',
    'main{max-width:46rem;margin:0 auto;padding:2rem var(--book-gap);}',
    'h1,h2,h3,h4,h5,h6{line-height:1.25;}',
    'pre{background:var(--book-code-bg);padding:var(--book-gap);border-radius:var(--book-radius);overflow-x:auto;}',
    'code{font-family:ui-monospace,monospace;font-size:.92em;}',
    'table{border-collapse:collapse;width:100%;}',
    'th,td{border:1px solid var(--book-border);padding:.35rem .6rem;text-align:left;}',
    'a{color:var(--book-accent);}',
    '.cite{display:inline-block;padding:0 .4em;border:1px solid var(--book-border);border-radius:999px;font-size:.8em;color:var(--book-muted);}',
    '[data-book-node="callout"]{border-left:4px solid var(--book-accent);padding:.5rem var(--book-gap);border-radius:var(--book-radius);background:var(--book-note);}',
    '[data-tone="warning"]{background:var(--book-warning);}',
    '[data-tone="tip"]{background:var(--book-tip);}',
    '[data-book-node="claim_cite"]{margin:var(--book-gap) 0;padding-left:var(--book-gap);border-left:3px solid var(--book-border);color:var(--book-muted);}',
    '[data-book-node="qa_thread"]{margin:var(--book-gap) 0;padding:.5rem var(--book-gap);border:1px dashed var(--book-border);border-radius:var(--book-radius);font-size:.92em;}',
    '[data-author="owner"]::before{content:"Owner: ";font-weight:600;}',
    '[data-author="agent"]::before{content:"Agent: ";font-weight:600;}',
    '[data-book-node="quiz_card"]{padding:var(--book-gap);border:1px solid var(--book-border);border-radius:var(--book-radius);}',
    '[data-book-node="tier_block"]{border-top:2px solid var(--book-border);margin-top:var(--book-gap);}',
    '.exported-at{color:var(--book-muted);font-size:.85em;}',
  ].join('');
}

/** Renders a full sandbox-safe HTML5 document; no network access and only one hashed inline script. */
export function compileBookToHtml(ast: BookAst, opts: BookHtmlOptions): string {
  const frontmatter = canonicalJson(ast.frontmatter).replace(/</g, '\\u003c');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${BOOK_READER_CSP}">`,
    `<title>${escapeHtml(ast.frontmatter.title)}</title>`,
    `<style>${renderStyles()}</style>`,
    '</head>',
    '<body>',
    `<header><p class="exported-at">${escapeHtml(opts.exportedAt)}</p></header>`,
    `<script type="application/json" id="book-frontmatter">${frontmatter}</script>`,
    `<main data-book-node="book">${ast.children.map(renderChapter).join('')}</main>`,
    `<script>${BOOK_READER_SCRIPT}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

const DATA_ATTRIBUTES = [
  'dataBookNode',
  'dataBookTitle',
  'dataBookQuote',
  'dataBookPrompt',
  'dataBookAnswer',
  'dataLang',
  'dataUnit',
  'dataRev',
  'dataTone',
  'dataTier',
  'dataAnchor',
  'dataCard',
  'dataAuthor',
] as const;

const SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  clobber: [],
  clobberPrefix: '',
  strip: ['script', 'style', 'head', 'header', 'footer', 'nav', 'title', 'button'],
  tagNames: [
    'html',
    'body',
    'main',
    'section',
    'article',
    'div',
    'span',
    'aside',
    'blockquote',
    'details',
    'summary',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'p',
    'ul',
    'ol',
    'li',
    'pre',
    'code',
    'em',
    'i',
    'strong',
    'b',
    'a',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
  ],
  attributes: {
    '*': [...DATA_ATTRIBUTES],
    a: ['href'],
  },
  protocols: { href: ['http', 'https'] },
};

function fail(message: string): Result<never, AppError> {
  return err(appError('validation_failed', message));
}

type Node = RootContent | ElementContent;

function isElement(node: Node): node is Element {
  return node.type === 'element';
}

function textOf(node: Node): string {
  if (node.type === 'text') {
    return node.value;
  }
  if (node.type === 'element') {
    return node.children.map(textOf).join('');
  }
  return '';
}

function prop(el: Element, name: string): string | null {
  const value = el.properties[name];
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
}

function findById(nodes: readonly Node[], id: string): Element | null {
  for (const node of nodes) {
    if (isElement(node)) {
      if (node.properties['id'] === id) {
        return node;
      }
      const inner = findById(node.children, id);
      if (inner !== null) {
        return inner;
      }
    }
  }
  return null;
}

function mapAll<T, U>(
  items: readonly T[],
  fn: (item: T) => Result<U, AppError>,
): Result<U[], AppError> {
  const out: U[] = [];
  for (const item of items) {
    const mapped = fn(item);
    if (!mapped.ok) {
      return mapped;
    }
    out.push(mapped.value);
  }
  return ok(out);
}

function inlinesOf(nodes: readonly ElementContent[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    if (node.type === 'text') {
      out.push({ kind: 'text', value: node.value });
      continue;
    }
    if (node.type !== 'element') {
      continue;
    }
    const children = inlinesOf(node.children);
    const unit = prop(node, 'dataUnit');
    const rev = prop(node, 'dataRev');
    if (node.tagName === 'span' && unit !== null && rev !== null && /^[0-9]+$/.test(rev)) {
      out.push({ kind: 'cite', unitKey: unit, revision: Number(rev) });
    } else if (node.tagName === 'code') {
      out.push({ kind: 'code', value: textOf(node) });
    } else if (node.tagName === 'em' || node.tagName === 'i') {
      out.push({ kind: 'emphasis', children });
    } else if (node.tagName === 'strong' || node.tagName === 'b') {
      out.push({ kind: 'strong', children });
    } else if (node.tagName === 'a') {
      const href = prop(node, 'href');
      if (href === null) {
        out.push(...children);
      } else {
        out.push({ kind: 'link', href, children });
      }
    } else {
      out.push(...children);
    }
  }
  return out;
}

function elementChildren(el: Element): Element[] {
  return el.children.filter(isElement);
}

function isBlank(node: Node): boolean {
  return node.type === 'text' && node.value.trim() === '';
}

function blockFromElement(el: Element): Result<Block[], AppError> {
  const declared = prop(el, 'dataBookNode');
  const tag = el.tagName;
  const kind = declared ?? plainKind(el);
  switch (kind) {
    case 'heading': {
      const depth = Number(tag.slice(1));
      if (!/^h[2-6]$/.test(tag)) {
        return fail('heading must be an h2 to h6 element');
      }
      return ok([
        { kind: 'heading', depth: depth as 2 | 3 | 4 | 5 | 6, children: inlinesOf(el.children) },
      ]);
    }
    case 'paragraph':
      return ok([{ kind: 'paragraph', children: inlinesOf(el.children) }]);
    case 'list':
      return ok([
        {
          kind: 'list',
          ordered: tag === 'ol',
          items: elementChildren(el)
            .filter((item) => item.tagName === 'li')
            .map((item) => inlinesOf(item.children)),
        },
      ]);
    case 'code_block': {
      const code = elementChildren(el).find((child) => child.tagName === 'code');
      return ok([{ kind: 'code_block', lang: prop(el, 'dataLang'), value: textOf(code ?? el) }]);
    }
    case 'table': {
      const rows: Element[][] = [];
      const collect = (node: Element): void => {
        for (const child of elementChildren(node)) {
          if (child.tagName === 'tr') {
            rows.push(
              elementChildren(child).filter(
                (cell) => cell.tagName === 'th' || cell.tagName === 'td',
              ),
            );
          } else {
            collect(child);
          }
        }
      };
      collect(el);
      const [header, ...rest] = rows;
      if (header === undefined) {
        return fail('table has no header row');
      }
      const cells = (row: readonly Element[]): Inline[][] =>
        row.map((cell) => inlinesOf(cell.children));
      return ok([{ kind: 'table', header: cells(header), rows: rest.map(cells) }]);
    }
    case 'callout': {
      const tone = prop(el, 'dataTone');
      if (tone !== 'note' && tone !== 'warning' && tone !== 'tip') {
        return fail('callout requires data-tone note, warning or tip');
      }
      const summary = elementChildren(el).find((child) => child.tagName === 'summary');
      const rest = el.children.filter((child) => child !== summary);
      const children = blocksFromNodes(rest);
      return children.ok
        ? ok([
            {
              kind: 'callout',
              tone,
              title: summary === undefined ? '' : textOf(summary),
              children: children.value,
            },
          ])
        : children;
    }
    case 'claim_cite': {
      const unit = prop(el, 'dataUnit');
      const rev = prop(el, 'dataRev');
      const quote = elementChildren(el).find((child) => prop(child, 'dataBookQuote') !== null);
      if (unit === null || rev === null || !/^[0-9]+$/.test(rev) || quote === undefined) {
        return fail('claim_cite requires data-unit, data-rev and a quote');
      }
      return ok([
        { kind: 'claim_cite', unitKey: unit, revision: Number(rev), quote: textOf(quote) },
      ]);
    }
    case 'qa_thread': {
      const anchor = prop(el, 'dataAnchor');
      if (anchor === null) {
        return fail('qa_thread requires data-anchor');
      }
      const entries = mapAll<Element, QaEntry>(
        elementChildren(el).filter((child) => prop(child, 'dataAuthor') !== null),
        (child) => {
          const author = prop(child, 'dataAuthor');
          if (author !== 'owner' && author !== 'agent') {
            return fail('qa_thread author must be owner or agent');
          }
          return ok({ author: author, text: textOf(child) });
        },
      );
      return entries.ok ? ok([{ kind: 'qa_thread', anchor, entries: entries.value }]) : entries;
    }
    case 'quiz_card': {
      const prompt = elementChildren(el).find((child) => prop(child, 'dataBookPrompt') !== null);
      const answer = elementChildren(el).find((child) => prop(child, 'dataBookAnswer') !== null);
      if (prompt === undefined || answer === undefined) {
        return fail('quiz_card requires a prompt and an answer');
      }
      return ok([
        {
          kind: 'quiz_card',
          prompt: textOf(prompt),
          answer: textOf(answer),
          cardRef: prop(el, 'dataCard'),
        },
      ]);
    }
    case 'tier_block': {
      const tier = prop(el, 'dataTier');
      if (tier !== 'T1' && tier !== 'T2' && tier !== 'T3') {
        return fail('tier_block requires data-tier T1, T2 or T3');
      }
      const children = blocksFromNodes(el.children);
      return children.ok ? ok([{ kind: 'tier_block', tier, children: children.value }]) : children;
    }
    case 'wrapper':
      return blocksFromNodes(el.children);
    default:
      return fail(`unsupported book node: ${kind}`);
  }
}

function plainKind(el: Element): string {
  switch (el.tagName) {
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading';
    case 'p':
    case 'blockquote':
      return 'paragraph';
    case 'ul':
    case 'ol':
      return 'list';
    case 'pre':
      return 'code_block';
    case 'table':
      return 'table';
    default:
      return 'wrapper';
  }
}

function blocksFromNodes(nodes: readonly Node[]): Result<Block[], AppError> {
  const out: Block[] = [];
  for (const node of nodes) {
    if (isElement(node)) {
      const blocks = blockFromElement(node);
      if (!blocks.ok) {
        return blocks;
      }
      out.push(...blocks.value);
    } else if (node.type === 'text' && !isBlank(node)) {
      out.push({ kind: 'paragraph', children: [{ kind: 'text', value: node.value }] });
    }
  }
  return ok(out);
}

function flattenTop(nodes: readonly Node[]): Node[] {
  const out: Node[] = [];
  for (const node of nodes) {
    if (
      isElement(node) &&
      prop(node, 'dataBookNode') === null &&
      node.tagName !== 'h1' &&
      plainKind(node) === 'wrapper'
    ) {
      out.push(...flattenTop(node.children));
    } else if (isElement(node) && prop(node, 'dataBookNode') === 'book') {
      out.push(...flattenTop(node.children));
    } else {
      out.push(node);
    }
  }
  return out;
}

function chapterTitle(el: Element): string {
  const heading = elementChildren(el).find((child) => prop(child, 'dataBookTitle') !== null);
  return textOf(heading ?? el);
}

function parseFrontmatterJson(
  root: Root,
  supplied: BookFrontmatter | undefined,
): Result<unknown, AppError> {
  const script = findById(root.children, 'book-frontmatter');
  if (script === null) {
    return supplied === undefined ? fail('book frontmatter is required') : ok(supplied);
  }
  try {
    return ok(JSON.parse(textOf(script)));
  } catch {
    return fail('book frontmatter JSON is not valid');
  }
}

/** Imports rendered or plain HTML through the sanitiser allowlist and returns a normalised BookAst. */
export function parseHtmlToBook(
  html: string,
  opts?: BookHtmlImportOptions,
): Result<BookAst, AppError> {
  const parsed = unified().use(rehypeParse).parse(html);
  const frontmatter = parseFrontmatterJson(parsed, opts?.frontmatter);
  if (!frontmatter.ok) {
    return frontmatter;
  }
  const sanitised = unified().use(rehypeSanitize, SANITIZE_SCHEMA).runSync(parsed);
  const top = flattenTop(sanitised.children);
  const chapters: Chapter[] = [];
  let title: string | null = null;
  let pending: Node[] = [];
  const flush = (): Result<null, AppError> => {
    if (title === null) {
      return ok(null);
    }
    const children = blocksFromNodes(pending);
    if (!children.ok) {
      return children;
    }
    chapters.push({ kind: 'chapter', title, children: children.value });
    return ok(null);
  };
  for (const node of top) {
    if (isElement(node) && prop(node, 'dataBookNode') === 'chapter') {
      const closed = flush();
      if (!closed.ok) {
        return closed;
      }
      const children = blocksFromNodes(
        node.children.filter(
          (child) => !(isElement(child) && prop(child, 'dataBookTitle') !== null),
        ),
      );
      if (!children.ok) {
        return children;
      }
      chapters.push({ kind: 'chapter', title: chapterTitle(node), children: children.value });
      title = null;
      pending = [];
    } else if (isElement(node) && node.tagName === 'h1') {
      const closed = flush();
      if (!closed.ok) {
        return closed;
      }
      title = textOf(node);
      pending = [];
    } else if (title === null) {
      if (!isBlank(node)) {
        return fail('content before the first chapter heading');
      }
    } else {
      pending.push(node);
    }
  }
  const closed = flush();
  if (!closed.ok) {
    return closed;
  }
  return validateBookAst({ kind: 'book', frontmatter: frontmatter.value, children: chapters });
}

type QaEntry = Extract<Block, { readonly kind: 'qa_thread' }>['entries'][number];
