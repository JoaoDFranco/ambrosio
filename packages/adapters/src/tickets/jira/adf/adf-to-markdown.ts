// SPDX-License-Identifier: Apache-2.0
// Atlassian Document Format to GFM Markdown rendering for read-only snapshots.

import { isAllowedLinkHref } from './adf-types';

type LooseMark = { readonly type: string; readonly attrs?: Record<string, unknown> };

type LooseNode = {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Record<string, unknown>;
  readonly marks?: readonly LooseMark[];
  readonly content?: readonly LooseNode[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNode(value: unknown): LooseNode | null {
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    return null;
  }
  return value as unknown as LooseNode;
}

function children(node: LooseNode): readonly LooseNode[] {
  if (!Array.isArray(node.content)) {
    return [];
  }
  return (node.content as readonly unknown[]).flatMap((child) => {
    const parsed = asNode(child);
    return parsed === null ? [] : [parsed];
  });
}

function attrString(node: LooseNode, key: string): string | null {
  const value = node.attrs?.[key];
  return typeof value === 'string' ? value : null;
}

const MARKDOWN_SPECIAL = /([\\`*_[\]<&])/g;

function escapeText(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, '\\$1');
}

function escapeUrl(url: string): string {
  return url.replace(
    /[()<>\s\\]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function renderTextNode(node: LooseNode): string {
  const text = node.text ?? '';
  const marks: readonly LooseMark[] = Array.isArray(node.marks)
    ? (node.marks as readonly LooseMark[])
    : [];
  const hasCode = marks.some((mark) => mark.type === 'code');
  let out = hasCode ? codeSpan(text) : escapeText(text);
  for (const mark of marks) {
    switch (mark.type) {
      case 'strong':
        out = `**${out}**`;
        break;
      case 'em':
        out = `*${out}*`;
        break;
      case 'strike':
        out = `~~${out}~~`;
        break;
      case 'link': {
        const href = mark.attrs?.['href'];
        if (typeof href === 'string' && isAllowedLinkHref(href)) {
          out = `[${out}](${escapeUrl(href)})`;
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function renderInline(node: LooseNode): string {
  switch (node.type) {
    case 'text':
      return renderTextNode(node);
    case 'hardBreak':
      return '  \n';
    case 'mention':
      return attrString(node, 'text') ?? '@user';
    case 'emoji':
      return attrString(node, 'text') ?? attrString(node, 'shortName') ?? '';
    case 'inlineCard': {
      const url = attrString(node, 'url');
      return url === null || !isAllowedLinkHref(url) ? '' : `<${escapeUrl(url)}>`;
    }
    case 'status':
      return attrString(node, 'text') ?? '';
    case 'date':
      return attrString(node, 'timestamp') ?? '';
    default:
      return children(node).map(renderInline).join('');
  }
}

function inlineText(node: LooseNode): string {
  return children(node).map(renderInline).join('');
}

function indentLines(text: string, prefix: string, firstPrefix: string): string {
  return text
    .split('\n')
    .map((line, index) => {
      if (line === '') {
        return '';
      }
      return `${index === 0 ? firstPrefix : prefix}${line}`;
    })
    .join('\n');
}

function renderListItem(item: LooseNode, marker: string): string {
  const body = renderBlocks(children(item)).trimEnd();
  return indentLines(body, ' '.repeat(marker.length), marker);
}

function renderTable(table: LooseNode): string {
  const rows = children(table).map((row) =>
    children(row).map((cell) =>
      renderBlocks(children(cell)).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' '),
    ),
  );
  if (rows.length === 0) {
    return '';
  }
  const width = Math.max(...rows.map((row) => row.length));
  const pad = (row: readonly string[]): string[] => [
    ...row,
    ...Array.from({ length: width - row.length }, () => ''),
  ];
  const [head, ...rest] = rows.map(pad);
  const lines = [
    `| ${(head ?? []).join(' | ')} |`,
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...rest.map((row) => `| ${row.join(' | ')} |`),
  ];
  return lines.join('\n');
}

function renderBlock(node: LooseNode): string {
  switch (node.type) {
    case 'paragraph':
      return inlineText(node);
    case 'heading': {
      const raw = node.attrs?.['level'];
      const level = typeof raw === 'number' ? Math.min(6, Math.max(1, Math.trunc(raw))) : 1;
      return `${'#'.repeat(level)} ${inlineText(node)}`;
    }
    case 'bulletList':
      return children(node)
        .map((item) => renderListItem(item, '- '))
        .join('\n');
    case 'orderedList': {
      const raw = node.attrs?.['order'];
      const start = typeof raw === 'number' ? Math.trunc(raw) : 1;
      return children(node)
        .map((item, index) => renderListItem(item, `${start + index}. `))
        .join('\n');
    }
    case 'taskList':
      return children(node)
        .map(
          (item) => `- [${attrString(item, 'state') === 'DONE' ? 'x' : ' '}] ${inlineText(item)}`,
        )
        .join('\n');
    case 'codeBlock': {
      const language = attrString(node, 'language') ?? '';
      const code = children(node)
        .map((part) => part.text ?? '')
        .join('');
      const longest = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((run) => run.length));
      const fence = '`'.repeat(longest + 1);
      return `${fence}${language}\n${code}\n${fence}`;
    }
    case 'blockquote':
      return indentLines(renderBlocks(children(node)).trimEnd(), '> ', '> ');
    case 'rule':
      return '---';
    case 'table':
      return renderTable(node);
    case 'mediaSingle':
    case 'mediaGroup':
      return '';
    default:
      return children(node).length > 0
        ? renderBlocks(children(node)).trimEnd()
        : renderInline(node);
  }
}

function renderBlocks(nodes: readonly LooseNode[]): string {
  return nodes
    .map(renderBlock)
    .filter((block) => block !== '')
    .join('\n\n');
}

/**
 * Renders an Atlassian Document Format document as GFM Markdown. Unknown nodes degrade to the
 * text of their children; a value that is not a document renders as an empty string.
 */
export function adfToMarkdown(doc: unknown): string {
  const root = asNode(doc);
  if (root === null) {
    return '';
  }
  if (root.type !== 'doc') {
    return renderBlock(root).trim();
  }
  return renderBlocks(children(root)).trim();
}
