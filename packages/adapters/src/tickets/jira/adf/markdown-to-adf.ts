// SPDX-License-Identifier: Apache-2.0
// GFM Markdown to Atlassian Document Format conversion.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type {
  BlockContent,
  Blockquote,
  Code,
  Heading,
  Image,
  List,
  ListItem,
  Node,
  PhrasingContent,
  Root,
  RootContent,
  Table,
  TableCell,
} from 'mdast';
import type { Parent } from 'mdast';

import {
  ADF_TASK_STATE_CHECKED,
  ADF_TASK_STATE_UNCHECKED,
  createAdfDoc,
  isAllowedLinkHref,
  isNonEmptyAdfText,
  normalizeMarksForText,
  type AdfBlockquoteNode,
  type AdfDoc,
  type AdfListItemContentNode,
  type AdfListItemNode,
  type AdfInlineNode,
  type AdfMark,
  type AdfNestedBlockNode,
  type AdfParagraphNode,
  type AdfTableRowNode,
  type AdfTextNode,
  type AdfTopLevelBlockNode,
} from './adf-types';

type IdCounters = {
  taskList: number;
  taskItem: number;
};

function parseMarkdown(markdown: string): Result<Root> {
  try {
    const tree: Root = unified().use(remarkParse).use(remarkGfm).parse(markdown);
    return ok(tree);
  } catch (cause) {
    return err(appError('validation_failed', 'markdown parse failed', undefined, cause));
  }
}

function placeholderText(): AdfTextNode {
  return { type: 'text', text: ' ' };
}

function emptyParagraph(): AdfParagraphNode {
  return { type: 'paragraph', content: [] };
}

function textNode(text: string, marks: readonly AdfMark[] = []): AdfTextNode | undefined {
  if (!isNonEmptyAdfText(text)) {
    return undefined;
  }
  const normalized = normalizeMarksForText(marks);
  return normalized.length > 0
    ? { type: 'text', text, marks: [...normalized] }
    : { type: 'text', text };
}

function mergeInline(nodes: readonly AdfInlineNode[]): AdfInlineNode[] {
  return nodes.filter((node) => node.type !== 'text' || isNonEmptyAdfText(node.text));
}

function inlineFromText(value: string, marks: readonly AdfMark[] = []): AdfInlineNode[] {
  const node = textNode(value, marks);
  return node === undefined ? [] : [node];
}

function convertPhrasing(node: PhrasingContent, marks: readonly AdfMark[] = []): AdfInlineNode[] {
  switch (node.type) {
    case 'text':
      return inlineFromText(node.value, marks);
    case 'inlineCode': {
      const codeMark: AdfMark = { type: 'code' };
      return inlineFromText(node.value, normalizeMarksForText([...marks, codeMark]));
    }
    case 'strong':
      return node.children.flatMap((child) =>
        convertPhrasing(child, [...marks, { type: 'strong' }]),
      );
    case 'emphasis':
      return node.children.flatMap((child) => convertPhrasing(child, [...marks, { type: 'em' }]));
    case 'delete':
      return node.children.flatMap((child) =>
        convertPhrasing(child, [...marks, { type: 'strike' }]),
      );
    case 'link': {
      if (!isAllowedLinkHref(node.url)) {
        return node.children.flatMap((child) => convertPhrasing(child, marks));
      }
      const linkMark: AdfMark = { type: 'link', attrs: { href: node.url } };
      return node.children.flatMap((child) =>
        convertPhrasing(child, normalizeMarksForText([...marks, linkMark])),
      );
    }
    case 'break':
      return [{ type: 'hardBreak' }];
    case 'html':
      return inlineFromText(node.value, marks);
    case 'image': {
      const fallback = imagePlainText(node);
      return inlineFromText(fallback, marks);
    }
    case 'footnoteReference':
    case 'imageReference':
    case 'linkReference':
    case 'textDirective':
      return inlineFromText(extractPlainText(node), marks);
    default: {
      const unknown: never = node;
      return inlineFromText(extractPlainText(unknown), marks);
    }
  }
}

function imagePlainText(node: Image): string {
  if (node.alt !== undefined && node.alt !== null && node.alt.length > 0) {
    return node.alt;
  }
  return node.url;
}

function extractPlainText(node: Node): string {
  if ('value' in node && typeof node.value === 'string') {
    return node.value;
  }
  if ('children' in node && Array.isArray((node as Parent).children)) {
    return (node as Parent).children.map((child) => extractPlainText(child as Node)).join('');
  }
  if ('alt' in node && typeof (node as Image).alt === 'string') {
    return (node as Image).alt ?? '';
  }
  if ('url' in node && typeof (node as Image).url === 'string') {
    return (node as Image).url;
  }
  return '';
}

function paragraphFromPhrasing(children: readonly PhrasingContent[]): AdfParagraphNode | undefined {
  const content = mergeInline(children.flatMap((child) => convertPhrasing(child)));
  if (content.length === 0) {
    return undefined;
  }
  return { type: 'paragraph', content };
}

function paragraphFromInline(content: readonly AdfInlineNode[]): AdfParagraphNode | undefined {
  const merged = mergeInline(content);
  if (merged.length === 0) {
    return undefined;
  }
  return { type: 'paragraph', content: merged };
}

function headingLevel(depth: number): 1 | 2 | 3 | 4 | 5 | 6 {
  if (depth <= 1) {
    return 1;
  }
  if (depth >= 6) {
    return 6;
  }
  return depth as 1 | 2 | 3 | 4 | 5 | 6;
}

function convertHeading(node: Heading): AdfNestedBlockNode {
  const level = headingLevel(node.depth);
  const content = mergeInline(node.children.flatMap((child) => convertPhrasing(child)));
  return { type: 'heading', attrs: { level }, content };
}

function convertCodeBlock(node: Code): AdfNestedBlockNode {
  const text = textNode(node.value);
  const content = text === undefined ? [] : [text];
  const language = node.lang ?? undefined;
  return language === undefined
    ? { type: 'codeBlock', content }
    : { type: 'codeBlock', attrs: { language }, content };
}

function prependTaskPrefix(
  blocks: AdfListItemContentNode[],
  checked: boolean,
): AdfListItemContentNode[] {
  const prefix = checked ? '[x] ' : '[ ] ';
  if (blocks.length === 0) {
    return [{ type: 'paragraph', content: [{ type: 'text', text: prefix.trimEnd() }] }];
  }
  const first = blocks[0];
  if (first?.type !== 'paragraph') {
    return [{ type: 'paragraph', content: [{ type: 'text', text: prefix }] }, ...blocks];
  }
  const content = [...first.content];
  const textIndex = content.findIndex((node) => node.type === 'text');
  if (textIndex === -1) {
    return [
      { type: 'paragraph', content: [{ type: 'text', text: prefix }, ...content] },
      ...blocks.slice(1),
    ];
  }
  const existing = content[textIndex];
  if (existing?.type !== 'text') {
    return blocks;
  }
  const updated = [...content];
  updated[textIndex] = { ...existing, text: `${prefix}${existing.text}` };
  return [{ ...first, content: updated }, ...blocks.slice(1)];
}

function ensureListItemStartsWithParagraph(
  blocks: AdfListItemContentNode[],
): AdfListItemContentNode[] {
  if (blocks.length === 0) {
    return [emptyParagraph()];
  }
  if (blocks[0]?.type !== 'paragraph') {
    return [emptyParagraph(), ...blocks];
  }
  return blocks;
}

function adfInlinePlainText(content: readonly AdfInlineNode[]): string {
  return content.map((node) => (node.type === 'text' ? node.text : ' ')).join('');
}

function plainTextParagraphs(text: string): AdfParagraphNode[] {
  const paragraph = paragraphFromInline(inlineFromText(text));
  return paragraph === undefined ? [] : [paragraph];
}

function tableRowPlainText(row: AdfTableRowNode): string {
  return row.content
    .map((cell) =>
      cell.content
        .flatMap((block) => toListItemContent(block))
        .map((block) => listItemContentPlainText(block))
        .join(' '),
    )
    .join(' | ');
}

function listItemContentPlainText(block: AdfListItemContentNode): string {
  switch (block.type) {
    case 'paragraph':
      return adfInlinePlainText(block.content);
    case 'codeBlock':
      return block.content.map((node) => node.text).join('');
    case 'bulletList':
    case 'orderedList':
      return block.content
        .map((item) => item.content.map((child) => listItemContentPlainText(child)).join(' '))
        .join(' ');
    default:
      return assertNever(block);
  }
}

/** Keeps blocks the ADF schema allows inside listItem and blockquote; degrades the rest to text. */
function toListItemContent(block: AdfTopLevelBlockNode): AdfListItemContentNode[] {
  switch (block.type) {
    case 'paragraph':
    case 'bulletList':
    case 'orderedList':
    case 'codeBlock':
      return [block];
    case 'heading': {
      const paragraph = paragraphFromInline(block.content);
      return paragraph === undefined ? [] : [paragraph];
    }
    case 'blockquote':
      return [...block.content];
    case 'rule':
      return plainTextParagraphs('---');
    case 'taskList':
      return block.content.flatMap((item) => {
        const prefix = item.attrs.state === ADF_TASK_STATE_CHECKED ? '[x] ' : '[ ] ';
        const paragraph = paragraphFromInline([{ type: 'text', text: prefix }, ...item.content]);
        return paragraph === undefined ? [] : [paragraph];
      });
    case 'table':
      return block.content.flatMap((row) => plainTextParagraphs(tableRowPlainText(row)));
    default:
      return assertNever(block);
  }
}

function listItemBlocks(item: ListItem, counters: IdCounters): AdfListItemContentNode[] {
  const blocks = item.children
    .flatMap((child) => convertNestedBlock(child as BlockContent, counters))
    .flatMap((block) => toListItemContent(block));
  return ensureListItemStartsWithParagraph(blocks);
}

function isPureTaskList(list: List): boolean {
  return (
    list.children.length > 0 &&
    list.children.every((item) => item.checked !== null && item.checked !== undefined)
  );
}

function convertList(list: List, counters: IdCounters): AdfTopLevelBlockNode {
  if (isPureTaskList(list)) {
    counters.taskList += 1;
    const localId = `tasklist-${String(counters.taskList)}`;
    const content = list.children.map((item) => {
      counters.taskItem += 1;
      const itemId = `task-${String(counters.taskItem)}`;
      const inline = mergeInline(
        item.children.flatMap((child) => {
          if (child.type === 'paragraph') {
            return child.children.flatMap((phrasing) => convertPhrasing(phrasing));
          }
          return [{ type: 'text', text: extractPlainText(child) } satisfies AdfTextNode];
        }),
      );
      return {
        type: 'taskItem' as const,
        attrs: {
          localId: itemId,
          state: item.checked === true ? ADF_TASK_STATE_CHECKED : ADF_TASK_STATE_UNCHECKED,
        },
        content: inline.length > 0 ? inline : [placeholderText()],
      };
    });
    return { type: 'taskList', attrs: { localId }, content };
  }

  const mapItem = (item: ListItem): AdfListItemNode => {
    let content = listItemBlocks(item, counters);
    if (item.checked !== null && item.checked !== undefined) {
      content = prependTaskPrefix(content, item.checked === true);
    }
    return { type: 'listItem', content };
  };

  if (list.ordered === true) {
    const order = list.start ?? 1;
    return {
      type: 'orderedList',
      attrs: { order },
      content: list.children.map(mapItem),
    };
  }

  return {
    type: 'bulletList',
    content: list.children.map(mapItem),
  };
}

function convertTable(table: Table): AdfTopLevelBlockNode {
  const rows = table.children.map((row, rowIndex) => ({
    type: 'tableRow' as const,
    content: row.children.map((cell: TableCell) => {
      const paragraph = paragraphFromPhrasing(cell.children);
      const cellBlocks = paragraph === undefined ? [emptyParagraph()] : [paragraph];
      if (rowIndex === 0) {
        return { type: 'tableHeader' as const, content: cellBlocks };
      }
      return { type: 'tableCell' as const, content: cellBlocks };
    }),
  }));
  return { type: 'table', content: rows };
}

function convertBlockquote(node: Blockquote, counters: IdCounters): AdfBlockquoteNode {
  const content = node.children
    .flatMap((child) => convertNestedBlock(child as BlockContent, counters))
    .flatMap((block) => toListItemContent(block));
  return {
    type: 'blockquote',
    content: content.length > 0 ? content : [emptyParagraph()],
  };
}

function convertNestedBlock(node: BlockContent, counters: IdCounters): AdfTopLevelBlockNode[] {
  switch (node.type) {
    case 'paragraph': {
      const paragraph = paragraphFromPhrasing(node.children);
      return paragraph === undefined ? [] : [paragraph];
    }
    case 'heading':
      return [convertHeading(node)];
    case 'code':
      return [convertCodeBlock(node)];
    case 'blockquote':
      return [convertBlockquote(node, counters)];
    case 'thematicBreak':
      return [{ type: 'rule' }];
    case 'list':
      return [convertList(node, counters)];
    case 'table':
      return [convertTable(node)];
    case 'html':
      return inlineParagraphFromPlain(node.value);
    case 'containerDirective':
    case 'leafDirective':
      return inlineParagraphFromPlain(extractPlainText(node));
    default: {
      const exhaustive: never = node;
      void exhaustive;
      return inlineParagraphFromPlain(extractPlainText(node));
    }
  }
}

function isTopLevelBlock(node: RootContent): node is BlockContent {
  return (
    node.type === 'paragraph' ||
    node.type === 'heading' ||
    node.type === 'code' ||
    node.type === 'blockquote' ||
    node.type === 'thematicBreak' ||
    node.type === 'list' ||
    node.type === 'table' ||
    node.type === 'html'
  );
}

function convertBlock(node: BlockContent, counters: IdCounters): AdfTopLevelBlockNode[] {
  return convertNestedBlock(node, counters);
}

function inlineParagraphFromPlain(text: string): AdfNestedBlockNode[] {
  const paragraph = paragraphFromInline(inlineFromText(text));
  return paragraph === undefined ? [] : [paragraph];
}

function convertRootContent(node: RootContent, counters: IdCounters): AdfTopLevelBlockNode[] {
  if (isTopLevelBlock(node)) {
    return convertBlock(node, counters);
  }
  return inlineParagraphFromPlain(extractPlainText(node));
}

function convertRoot(tree: Root): AdfDoc {
  const counters: IdCounters = { taskList: 0, taskItem: 0 };
  const content = tree.children.flatMap((child) => convertRootContent(child, counters));
  return createAdfDoc(content);
}

/** Converts GFM Markdown into a Jira ADF document. */
export function markdownToAdf(markdown: string): Result<AdfDoc> {
  const parsed = parseMarkdown(markdown);
  if (!parsed.ok) {
    return parsed;
  }
  return ok(convertRoot(parsed.value));
}
