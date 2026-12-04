// SPDX-License-Identifier: Apache-2.0
// Markdown codec for BookAst on the unified/remark stack; raw HTML is never emitted or accepted.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { BOOK_KINDS, BOOK_SHELVES } from '@ambrosio/schemas';
import type {
  Heading,
  Link,
  Parent,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from 'mdast';
import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';

import {
  bookAstHash,
  validateBookAst,
  type Block,
  type BookAst,
  type BookFrontmatter,
  type Chapter,
  type Inline,
} from './book-ast';

const FRONTMATTER_KEYS = [
  'slug',
  'title',
  'shelf',
  'collections',
  'tags',
  'book_kind',
  'current_rev',
] as const;

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkDirective);

type MdStringifier = { readonly stringify: (root: Root) => string };

const stringifiers = new Map<string, MdStringifier>();

function stringifyProcessor(bullet: '-' | '*', ordered: '.' | ')'): MdStringifier {
  const key = `${bullet}\0${ordered}`;
  const cached = stringifiers.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const proc = unified()
    .use(remarkStringify, {
      bullet,
      bulletOther: bullet === '-' ? '*' : '-',
      bulletOrdered: ordered,
      incrementListMarker: false,
      fences: true,
      emphasis: '*',
      strong: '*',
      rule: '-',
    })
    .use(remarkGfm)
    .use(remarkDirective);
  const entry: MdStringifier = {
    stringify: (root: Root) => String(proc.stringify(root)),
  };
  stringifiers.set(key, entry);
  return entry;
}

function stringifyNode(node: RootContent, bullet: '-' | '*', ordered: '.' | ')'): string {
  const root: Root = { type: 'root', children: [node] };
  const text = stringifyProcessor(bullet, ordered).stringify(root);
  return text.replace(/\n+$/, '');
}

/**
 * Text directives start at a colon followed by a letter even after punctuation, which the
 * stringifier does not always escape; those colons are written as an explicit backslash escape.
 */
function textToMdast(value: string): PhrasingContent[] {
  const parts = value.split(/:(?=[A-Za-z])/);
  const out: PhrasingContent[] = [];
  parts.forEach((part, index) => {
    if (index > 0) {
      out.push({ type: 'html', value: '\\:' });
    }
    if (part !== '') {
      out.push({ type: 'text', value: part });
    }
  });
  return out;
}

function inlineToMdast(inline: Inline): PhrasingContent[] {
  switch (inline.kind) {
    case 'text':
      return textToMdast(inline.value);
    case 'code':
      return [{ type: 'inlineCode', value: inline.value }];
    case 'emphasis':
      return [{ type: 'emphasis', children: runToMdast(inline.children) }];
    case 'strong':
      return [{ type: 'strong', children: runToMdast(inline.children) }];
    case 'link':
      return [{ type: 'link', url: inline.href, children: runToMdast(inline.children) }];
    case 'cite':
      return [
        {
          type: 'textDirective',
          name: 'cite',
          attributes: {},
          children: textToMdast(`${inline.unitKey}@r${String(inline.revision)}`),
        },
      ];
  }
}

function runToMdast(run: readonly Inline[]): PhrasingContent[] {
  return run.flatMap(inlineToMdast);
}

function paragraphOf(text: string): Paragraph {
  return { type: 'paragraph', children: textToMdast(text) };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;');
}

function attributeText(pairs: readonly (readonly [string, string])[]): string {
  if (pairs.length === 0) {
    return '';
  }
  return `{${pairs.map(([key, value]) => `${key}="${escapeAttribute(value)}"`).join(' ')}}`;
}

function containerDepth(block: Block): number {
  switch (block.kind) {
    case 'callout':
    case 'tier_block':
      return 1 + Math.max(0, ...block.children.map(containerDepth));
    case 'qa_thread':
    case 'quiz_card':
      return 1;
    case 'heading':
    case 'paragraph':
    case 'list':
    case 'code_block':
    case 'table':
    case 'claim_cite':
      return 0;
  }
}

function container(
  name: string,
  attrs: readonly (readonly [string, string])[],
  depth: number,
  inner: string,
): string {
  const fence = ':'.repeat(2 + depth);
  const open = `${fence}${name}${attributeText(attrs)}`;
  return inner === '' ? `${open}\n${fence}` : `${open}\n${inner}\n${fence}`;
}

function emitBlocks(blocks: readonly Block[]): string {
  const parts: string[] = [];
  let previousList = false;
  let flip = false;
  for (const block of blocks) {
    if (block.kind === 'list') {
      flip = previousList ? !flip : false;
    }
    previousList = block.kind === 'list';
    parts.push(emitBlock(block, flip));
  }
  return parts.join('\n\n');
}

function emitBlock(block: Block, flip: boolean): string {
  const bullet = flip ? '*' : '-';
  const ordered = flip ? ')' : '.';
  switch (block.kind) {
    case 'heading': {
      const node: Heading = {
        type: 'heading',
        depth: block.depth,
        children: runToMdast(block.children),
      };
      return stringifyNode(node, bullet, ordered);
    }
    case 'paragraph':
      return stringifyNode(
        { type: 'paragraph', children: runToMdast(block.children) },
        bullet,
        ordered,
      );
    case 'list': {
      const node: List = {
        type: 'list',
        ordered: block.ordered,
        spread: false,
        children: block.items.map((item): ListItem => ({
          type: 'listItem',
          spread: false,
          children: [{ type: 'paragraph', children: runToMdast(item) }],
        })),
      };
      return stringifyNode(node, bullet, ordered);
    }
    case 'code_block':
      return stringifyNode({ type: 'code', lang: block.lang, value: block.value }, bullet, ordered);
    case 'table': {
      const node: Table = {
        type: 'table',
        children: [block.header, ...block.rows].map((row) => ({
          type: 'tableRow',
          children: row.map((cell) => ({ type: 'tableCell', children: runToMdast(cell) })),
        })),
      };
      return stringifyNode(node, bullet, ordered);
    }
    case 'callout':
      return container(
        'callout',
        [
          ['tone', block.tone],
          ['title', block.title],
        ],
        containerDepth(block),
        emitBlocks(block.children),
      );
    case 'tier_block':
      return container(
        'tier_block',
        [['tier', block.tier]],
        containerDepth(block),
        emitBlocks(block.children),
      );
    case 'claim_cite':
      return `::claim_cite${attributeText([
        ['unit', block.unitKey],
        ['rev', String(block.revision)],
        ['quote', block.quote],
      ])}`;
    case 'qa_thread': {
      const list: List = {
        type: 'list',
        ordered: false,
        spread: false,
        children: block.entries.map((entry): ListItem => ({
          type: 'listItem',
          spread: false,
          children: [
            {
              type: 'paragraph',
              children: [
                { type: 'strong', children: [{ type: 'text', value: `${entry.author}:` }] },
                ...textToMdast(` ${entry.text}`),
              ],
            },
          ],
        })),
      };
      const inner = block.entries.length === 0 ? '' : stringifyNode(list, '-', '.');
      return container('qa_thread', [['anchor', block.anchor]], 1, inner);
    }
    case 'quiz_card': {
      const inner = [
        stringifyNode(paragraphOf(`Q: ${block.prompt}`), '-', '.'),
        stringifyNode(paragraphOf(`A: ${block.answer}`), '-', '.'),
      ].join('\n\n');
      const attrs: (readonly [string, string])[] =
        block.cardRef === null ? [] : [['card', block.cardRef]];
      return container('quiz_card', attrs, 1, inner);
    }
  }
}

function emitFrontmatter(fm: BookFrontmatter): string {
  return [
    '---',
    `slug: ${JSON.stringify(fm.slug)}`,
    `title: ${JSON.stringify(fm.title)}`,
    `shelf: ${JSON.stringify(fm.shelf)}`,
    `collections: ${JSON.stringify(fm.collections)}`,
    `tags: ${JSON.stringify(fm.tags)}`,
    `book_kind: ${JSON.stringify(fm.book_kind)}`,
    `current_rev: ${JSON.stringify(fm.current_rev)}`,
    '---',
  ].join('\n');
}

function emitChapter(chapter: Chapter): string {
  const heading = stringifyNode(
    { type: 'heading', depth: 1, children: textToMdast(chapter.title) },
    '-',
    '.',
  );
  const body = emitBlocks(chapter.children);
  return body === '' ? heading : `${heading}\n\n${body}`;
}

/** Renders a book to Markdown with YAML frontmatter and directive containers. */
export function compileBookToMarkdown(ast: BookAst): string {
  const chapters = ast.children.map(emitChapter).join('\n\n');
  const head = emitFrontmatter(ast.frontmatter);
  return chapters === '' ? `${head}\n` : `${head}\n\n${chapters}\n`;
}

function fail(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Result<never, AppError> {
  return err(appError('validation_failed', message, details));
}

function parseFrontmatter(
  md: string,
): Result<{ readonly fm: BookFrontmatter; readonly body: string }, AppError> {
  const normalised = md.replace(/\r\n/g, '\n');
  if (!normalised.startsWith('---\n')) {
    return fail('book frontmatter is required', { key: 'frontmatter' });
  }
  const end = normalised.indexOf('\n---', 4);
  if (end < 0) {
    return fail('book frontmatter is not closed', { key: 'frontmatter' });
  }
  const block = normalised.slice(4, end);
  const afterFence = normalised.slice(end + 4);
  if (afterFence !== '' && !afterFence.startsWith('\n')) {
    return fail('book frontmatter is not closed', { key: 'frontmatter' });
  }
  const values = new Map<string, unknown>();
  for (const line of block === '' ? [] : block.split('\n')) {
    const colon = line.indexOf(': ');
    if (colon < 0) {
      return fail('malformed frontmatter line', { key: line });
    }
    const key = line.slice(0, colon);
    if (!(FRONTMATTER_KEYS as readonly string[]).includes(key)) {
      return fail(`unknown frontmatter key: ${key}`, { key });
    }
    if (values.has(key)) {
      return fail(`duplicate frontmatter key: ${key}`, { key });
    }
    try {
      values.set(key, JSON.parse(line.slice(colon + 2)));
    } catch {
      return fail(`frontmatter value is not valid: ${key}`, { key });
    }
  }
  for (const key of FRONTMATTER_KEYS) {
    if (!values.has(key)) {
      return fail(`missing frontmatter key: ${key}`, { key });
    }
  }
  const shelf = values.get('shelf');
  if (typeof shelf !== 'string' || !(BOOK_SHELVES as readonly string[]).includes(shelf)) {
    return fail('bad frontmatter value: shelf', { key: 'shelf' });
  }
  const kind = values.get('book_kind');
  if (typeof kind !== 'string' || !(BOOK_KINDS as readonly string[]).includes(kind)) {
    return fail('bad frontmatter value: book_kind', { key: 'book_kind' });
  }
  return ok({
    fm: Object.fromEntries(
      FRONTMATTER_KEYS.map((key) => [key, values.get(key)]),
    ) as BookFrontmatter,
    body: afterFence,
  });
}

function plainText(nodes: readonly PhrasingContent[]): Result<string, AppError> {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode') {
      out += node.value;
    } else if (node.type === 'html') {
      return fail('raw HTML is not allowed in books');
    } else if (node.type === 'textDirective') {
      return fail(`unknown directive: ${node.name}`);
    } else if ('children' in node) {
      const inner = plainText(node.children);
      if (!inner.ok) {
        return inner;
      }
      out += inner.value;
    }
  }
  return ok(out);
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

function parseCite(label: string): { readonly unitKey: string; readonly revision: number } | null {
  const at = label.lastIndexOf('@r');
  if (at <= 0) {
    return null;
  }
  const digits = label.slice(at + 2);
  if (!/^[0-9]+$/.test(digits)) {
    return null;
  }
  return { unitKey: label.slice(0, at), revision: Number(digits) };
}

/** Literal autolinks are synthesised from text by the parser; they are text in the book. */
function isLiteralAutolink(node: Link, body: string): boolean {
  const start = node.position?.start.offset;
  if (start === undefined) {
    return true;
  }
  const lead = body.charAt(start);
  return lead !== '[' && lead !== '<';
}

function demoteLiteralAutolinks(node: Parent, body: string): void {
  node.children = node.children.map((child): RootContent => {
    if (child.type === 'link' && isLiteralAutolink(child, body)) {
      const text = plainText(child.children);
      return { type: 'text', value: text.ok ? text.value : '' };
    }
    if ('children' in child) {
      demoteLiteralAutolinks(child, body);
    }
    return child;
  });
}

function inlineFromMdast(node: PhrasingContent): Result<Inline, AppError> {
  switch (node.type) {
    case 'text':
      return ok({ kind: 'text', value: node.value });
    case 'inlineCode':
      return ok({ kind: 'code', value: node.value });
    case 'emphasis':
    case 'strong': {
      const children = mapAll(node.children, inlineFromMdast);
      return children.ok ? ok({ kind: node.type, children: children.value }) : children;
    }
    case 'link': {
      const children = mapAll(node.children, inlineFromMdast);
      return children.ok
        ? ok({ kind: 'link', href: node.url, children: children.value })
        : children;
    }
    case 'textDirective': {
      if (node.name !== 'cite') {
        return fail(`unknown directive: ${node.name}`);
      }
      const label = plainText(node.children);
      if (!label.ok) {
        return label;
      }
      const cite = parseCite(label.value);
      return cite === null ? fail('malformed cite directive') : ok({ kind: 'cite', ...cite });
    }
    case 'html':
      return fail('raw HTML is not allowed in books');
    case 'break':
    case 'delete':
    case 'footnoteReference':
    case 'image':
    case 'imageReference':
    case 'linkReference':
      return fail(`unsupported inline markdown construct: ${node.type}`);
  }
}

function runFromMdast(nodes: readonly PhrasingContent[]): Result<Inline[], AppError> {
  return mapAll(nodes, inlineFromMdast);
}

function attr(
  attributes: Readonly<Record<string, string | null | undefined>> | null | undefined,
  key: string,
): string | null {
  const value = attributes?.[key];
  return typeof value === 'string' ? value : null;
}

function singleParagraph(item: ListItem): Result<readonly PhrasingContent[], AppError> {
  const first = item.children[0];
  if (item.children.length === 0) {
    return ok([]);
  }
  if (item.children.length !== 1 || first === undefined || first.type !== 'paragraph') {
    return fail('list items must contain a single paragraph');
  }
  return ok(first.children);
}

function blockFromMdast(node: RootContent): Result<Block, AppError> {
  switch (node.type) {
    case 'heading': {
      if (node.depth < 2) {
        return fail('chapter headings are only allowed at the top level');
      }
      const children = runFromMdast(node.children);
      return children.ok
        ? ok({ kind: 'heading', depth: node.depth as 2 | 3 | 4 | 5 | 6, children: children.value })
        : children;
    }
    case 'paragraph': {
      const children = runFromMdast(node.children);
      return children.ok ? ok({ kind: 'paragraph', children: children.value }) : children;
    }
    case 'list': {
      const items = mapAll(node.children, (item) => {
        const para = singleParagraph(item);
        return para.ok ? runFromMdast(para.value) : para;
      });
      return items.ok
        ? ok({ kind: 'list', ordered: node.ordered === true, items: items.value })
        : items;
    }
    case 'code':
      return ok({ kind: 'code_block', lang: node.lang ?? null, value: node.value });
    case 'table': {
      const rows = mapAll(node.children, (row) =>
        mapAll(row.children, (cell) => runFromMdast(cell.children)),
      );
      if (!rows.ok) {
        return rows;
      }
      const [header, ...rest] = rows.value;
      return header === undefined
        ? fail('table has no header row')
        : ok({ kind: 'table', header, rows: rest });
    }
    case 'html':
      return fail('raw HTML is not allowed in books');
    case 'leafDirective': {
      if (node.name !== 'claim_cite') {
        return fail(`unknown directive: ${node.name}`);
      }
      const unit = attr(node.attributes, 'unit');
      const rev = attr(node.attributes, 'rev');
      const quote = attr(node.attributes, 'quote');
      if (unit === null || rev === null || quote === null || !/^[0-9]+$/.test(rev)) {
        return fail('claim_cite requires unit, rev and quote attributes');
      }
      return ok({ kind: 'claim_cite', unitKey: unit, revision: Number(rev), quote });
    }
    case 'containerDirective':
      return containerFromMdast(node.name, node.attributes, node.children);
    case 'textDirective':
      return fail(`unknown directive: ${node.name}`);
    case 'blockquote':
    case 'break':
    case 'definition':
    case 'delete':
    case 'emphasis':
    case 'footnoteDefinition':
    case 'footnoteReference':
    case 'image':
    case 'imageReference':
    case 'inlineCode':
    case 'link':
    case 'linkReference':
    case 'listItem':
    case 'strong':
    case 'tableCell':
    case 'tableRow':
    case 'text':
    case 'thematicBreak':
    case 'yaml':
      return fail(`unsupported markdown construct: ${node.type}`);
  }
}

function prefixed(paragraph: RootContent | undefined, prefix: string): Result<string, AppError> {
  if (paragraph === undefined || paragraph.type !== 'paragraph') {
    return fail(`quiz_card requires a ${prefix} line`);
  }
  const text = plainText(paragraph.children);
  if (!text.ok) {
    return text;
  }
  if (!text.value.startsWith(prefix)) {
    return fail(`quiz_card requires a ${prefix} line`);
  }
  return ok(text.value.slice(prefix.length).replace(/^ /, ''));
}

function containerFromMdast(
  name: string,
  attributes: Readonly<Record<string, string | null | undefined>> | null | undefined,
  nodes: readonly RootContent[],
): Result<Block, AppError> {
  switch (name) {
    case 'callout': {
      const tone = attr(attributes, 'tone');
      const title = attr(attributes, 'title');
      if (tone !== 'note' && tone !== 'warning' && tone !== 'tip') {
        return fail('callout requires tone note, warning or tip', { key: 'tone' });
      }
      const children = mapAll(nodes, blockFromMdast);
      return children.ok
        ? ok({
            kind: 'callout',
            tone: tone,
            title: title ?? '',
            children: children.value,
          })
        : children;
    }
    case 'tier_block': {
      const tier = attr(attributes, 'tier');
      if (tier !== 'T1' && tier !== 'T2' && tier !== 'T3') {
        return fail('tier_block requires tier T1, T2 or T3', { key: 'tier' });
      }
      const children = mapAll(nodes, blockFromMdast);
      return children.ok
        ? ok({ kind: 'tier_block', tier: tier, children: children.value })
        : children;
    }
    case 'qa_thread': {
      const anchor = attr(attributes, 'anchor');
      if (anchor === null) {
        return fail('qa_thread requires an anchor', { key: 'anchor' });
      }
      const first = nodes[0];
      if (nodes.length > 1 || (first !== undefined && first.type !== 'list')) {
        return fail('qa_thread contains only a list of entries');
      }
      const entries = mapAll<ListItem, QaEntry>(
        first === undefined || first.type !== 'list' ? [] : first.children,
        (item) => {
          const para = singleParagraph(item);
          if (!para.ok) {
            return para;
          }
          const [lead, ...rest] = para.value;
          if (lead === undefined || lead.type !== 'strong') {
            return fail('qa_thread entries start with a bold author');
          }
          const label = plainText(lead.children);
          if (!label.ok) {
            return label;
          }
          const rest_ = plainText(rest);
          if (!rest_.ok) {
            return rest_;
          }
          const author = label.value.replace(/:$/, '');
          if (author !== 'owner' && author !== 'agent') {
            return fail('qa_thread author must be owner or agent');
          }
          return ok({
            author: author,
            text: rest_.value.replace(/^ /, ''),
          });
        },
      );
      return entries.ok ? ok({ kind: 'qa_thread', anchor, entries: entries.value }) : entries;
    }
    case 'quiz_card': {
      const prompt = prefixed(nodes[0], 'Q:');
      if (!prompt.ok) {
        return prompt;
      }
      const answer = prefixed(nodes[1], 'A:');
      if (!answer.ok) {
        return answer;
      }
      if (nodes.length !== 2) {
        return fail('quiz_card requires a Q: line and an A: line');
      }
      return ok({
        kind: 'quiz_card',
        prompt: prompt.value,
        answer: answer.value,
        cardRef: attr(attributes, 'card'),
      });
    }
    default:
      return fail(`unknown directive: ${name}`);
  }
}

/** Parses Markdown produced by {@link compileBookToMarkdown} back to a normalised BookAst. */
export function parseMarkdownToBook(md: string): Result<BookAst, AppError> {
  const front = parseFrontmatter(md);
  if (!front.ok) {
    return front;
  }
  const tree = parser.parse(front.value.body);
  demoteLiteralAutolinks(tree, front.value.body);
  const chapters: Chapter[] = [];
  let current: { title: string; nodes: RootContent[] } | null = null;
  const finish = (): Result<null, AppError> => {
    if (current === null) {
      return ok(null);
    }
    const children = mapAll(current.nodes, blockFromMdast);
    if (!children.ok) {
      return children;
    }
    chapters.push({ kind: 'chapter', title: current.title, children: children.value });
    return ok(null);
  };
  for (const node of tree.children) {
    if (node.type === 'heading' && node.depth === 1) {
      const closed = finish();
      if (!closed.ok) {
        return closed;
      }
      const title = plainText(node.children);
      if (!title.ok) {
        return title;
      }
      current = { title: title.value, nodes: [] };
      continue;
    }
    if (current === null) {
      return node.type === 'html'
        ? fail('raw HTML is not allowed in books')
        : fail('content before the first chapter heading');
    }
    current.nodes.push(node);
  }
  const closed = finish();
  if (!closed.ok) {
    return closed;
  }
  return validateBookAst({ kind: 'book', frontmatter: front.value.fm, children: chapters });
}

/** Checks that a book compiles to Markdown and parses back to the same tree. */
export function verifyBookRoundTrip(ast: BookAst): Result<void, AppError> {
  const parsed = parseMarkdownToBook(compileBookToMarkdown(ast));
  if (!parsed.ok) {
    return err(
      appError('invariant_violated', 'the book does not survive a Markdown round trip', {
        reason: parsed.error.message,
      }),
    );
  }
  if (bookAstHash(parsed.value) !== bookAstHash(ast)) {
    return err(
      appError('invariant_violated', 'the book changes when compiled to Markdown and parsed back'),
    );
  }
  return ok(undefined);
}

type QaEntry = Extract<Block, { readonly kind: 'qa_thread' }>['entries'][number];
