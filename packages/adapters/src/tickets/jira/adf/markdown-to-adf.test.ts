// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { isOk } from '@ambrosio/kernel';

import { ADF_TASK_STATE_CHECKED, ADF_TASK_STATE_UNCHECKED } from './adf-types';
import { markdownToAdf } from './markdown-to-adf';

describe('markdownToAdf', () => {
  it('maps GFM task lists to taskList nodes with unchecked and checked states and deterministic localIds', () => {
    const markdown = '- [ ] Open item\n- [x] Done item\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const doc = result.value;
    expect(doc.version).toBe(1);
    expect(doc.type).toBe('doc');
    const taskList = doc.content[0];
    expect(taskList?.type).toBe('taskList');
    if (taskList?.type !== 'taskList') {
      return;
    }
    expect(taskList.attrs.localId).toBe('tasklist-1');
    expect(taskList.content).toHaveLength(2);
    expect(taskList.content[0]?.attrs.localId).toBe('task-1');
    expect(taskList.content[0]?.attrs.state).toBe(ADF_TASK_STATE_UNCHECKED);
    expect(taskList.content[1]?.attrs.localId).toBe('task-2');
    expect(taskList.content[1]?.attrs.state).toBe(ADF_TASK_STATE_CHECKED);
  });

  it('maps a GFM table header row to tableHeader cells with paragraph content', () => {
    const markdown = '| Name | Count |\n| --- | --- |\n| Alpha | 1 |\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const table = result.value.content[0];
    expect(table?.type).toBe('table');
    if (table?.type !== 'table') {
      return;
    }
    const headerRow = table.content[0];
    expect(headerRow?.content[0]?.type).toBe('tableHeader');
    expect(headerRow?.content[1]?.type).toBe('tableHeader');
    const bodyRow = table.content[1];
    expect(bodyRow?.content[0]?.type).toBe('tableCell');
    const headerParagraph = headerRow?.content[0]?.content[0];
    expect(headerParagraph?.type).toBe('paragraph');
  });

  it('uses an empty paragraph for an empty table body cell', () => {
    const markdown = '| A |\n| --- |\n|  |\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const table = result.value.content[0];
    if (table?.type !== 'table') {
      return;
    }
    const bodyCell = table.content[1]?.content[0];
    expect(bodyCell?.type).toBe('tableCell');
    if (bodyCell?.type !== 'tableCell') {
      return;
    }
    const bodyParagraph = bodyCell.content[0];
    expect(bodyParagraph?.type).toBe('paragraph');
    if (bodyParagraph?.type === 'paragraph') {
      expect(bodyParagraph.content).toEqual([]);
    }
  });

  it('renders javascript links as plain text and https links as link marks', () => {
    const markdown = '[bad](javascript:alert(1)) and [good](https://example.com)\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const paragraph = result.value.content[0];
    expect(paragraph?.type).toBe('paragraph');
    if (paragraph?.type !== 'paragraph') {
      return;
    }
    const plain = paragraph.content.find(
      (node) => node.type === 'text' && node.text === 'bad' && node.marks === undefined,
    );
    expect(plain).toBeDefined();
    const linked = paragraph.content.find(
      (node) =>
        node.type === 'text' &&
        node.text === 'good' &&
        node.marks?.some((mark) => mark.type === 'link'),
    );
    expect(linked).toBeDefined();
  });

  it('keeps only the code mark when inline code appears inside bold text', () => {
    const markdown = '**before `code` after**\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const paragraph = result.value.content[0];
    expect(paragraph?.type).toBe('paragraph');
    if (paragraph?.type !== 'paragraph') {
      return;
    }
    const codeText = paragraph.content.find(
      (node): node is Extract<(typeof paragraph.content)[number], { type: 'text' }> =>
        node.type === 'text' && node.text === 'code',
    );
    expect(codeText?.marks).toEqual([{ type: 'code' }]);
  });

  it('preserves raw HTML inline as literal text and degrades images to alt text', () => {
    const html = markdownToAdf('<script>alert(1)</script>\n');
    expect(isOk(html)).toBe(true);
    if (!isOk(html)) {
      return;
    }
    const htmlParagraph = html.value.content[0];
    expect(htmlParagraph?.type).toBe('paragraph');
    if (htmlParagraph?.type !== 'paragraph') {
      return;
    }
    expect(
      htmlParagraph.content.some((node) => node.type === 'text' && node.text.includes('<script>')),
    ).toBe(true);

    const image = markdownToAdf('![diagram](https://example.com/x.png)\n');
    expect(isOk(image)).toBe(true);
    if (!isOk(image)) {
      return;
    }
    const imageParagraph = image.value.content[0];
    expect(imageParagraph?.type).toBe('paragraph');
    if (imageParagraph?.type !== 'paragraph') {
      return;
    }
    expect(imageParagraph.content).toEqual([{ type: 'text', text: 'diagram' }]);
  });

  it('starts list items with a paragraph when the first child is a code block', () => {
    const markdown = '- ```js\nx\n```\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const list = result.value.content[0];
    expect(list?.type).toBe('bulletList');
    if (list?.type !== 'bulletList') {
      return;
    }
    const item = list.content[0];
    expect(item?.type).toBe('listItem');
    if (item?.type !== 'listItem') {
      return;
    }
    expect(item.content[0]?.type).toBe('paragraph');
    if (item.content[0]?.type === 'paragraph') {
      expect(item.content[0].content).toEqual([]);
    }
    expect(item.content[1]?.type).toBe('codeBlock');
  });

  it('prefixes checkbox state on mixed bullet and task list items', () => {
    const markdown = '- plain\n- [x] done\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const list = result.value.content[0];
    expect(list?.type).toBe('bulletList');
    if (list?.type !== 'bulletList') {
      return;
    }
    const checkedItem = list.content[1];
    const firstText = checkedItem?.content[0];
    expect(firstText?.type).toBe('paragraph');
    if (firstText?.type !== 'paragraph') {
      return;
    }
    const textNode = firstText.content.find((node) => node.type === 'text');
    expect(textNode?.type === 'text' && textNode.text.startsWith('[x]')).toBe(true);
  });

  it('keeps only paragraph, list and code block nodes inside list items', () => {
    const allowed = ['paragraph', 'bulletList', 'orderedList', 'codeBlock'];
    for (const markdown of ['- # h\n', '- > q\n', '- a\n\n  ---\n', '- a\n  - [ ] t\n']) {
      const result = markdownToAdf(markdown);
      expect(isOk(result)).toBe(true);
      if (!isOk(result)) {
        return;
      }
      const list = result.value.content[0];
      expect(list?.type).toBe('bulletList');
      if (list?.type !== 'bulletList') {
        return;
      }
      for (const item of list.content) {
        for (const block of item.content) {
          expect(allowed).toContain(block.type);
        }
      }
    }
  });

  it('degrades a heading, a quote and a nested task list inside a list item to text paragraphs', () => {
    const heading = markdownToAdf('- # h\n');
    expect(isOk(heading)).toBe(true);
    if (!isOk(heading)) {
      return;
    }
    expect(heading.value.content).toEqual([
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'h' }] }],
          },
        ],
      },
    ]);

    const quote = markdownToAdf('- > q\n');
    expect(isOk(quote)).toBe(true);
    if (!isOk(quote)) {
      return;
    }
    expect(quote.value.content).toEqual([
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'q' }] }],
          },
        ],
      },
    ]);

    const tasks = markdownToAdf('- parent\n  - [ ] open\n  - [x] done\n');
    expect(isOk(tasks)).toBe(true);
    if (!isOk(tasks)) {
      return;
    }
    expect(tasks.value.content).toEqual([
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: '[ ] ' },
                  { type: 'text', text: 'open' },
                ],
              },
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: '[x] ' },
                  { type: 'text', text: 'done' },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('degrades a task list inside a quote to text paragraphs instead of dropping it', () => {
    const result = markdownToAdf('> - [ ] open\n');
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.content).toEqual([
      {
        type: 'blockquote',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: '[ ] ' },
              { type: 'text', text: 'open' },
            ],
          },
        ],
      },
    ]);
  });

  it('degrades footnotes, link reference definitions and reference links to plain text without throwing', () => {
    const markdown =
      'See [the docs][docs] and a note[^1].\n\n[docs]: https://example.com/docs\n\n[^1]: Footnote body.\n';
    const result = markdownToAdf(markdown);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    for (const block of result.value.content) {
      expect(block.type).toBe('paragraph');
      if (block.type !== 'paragraph') {
        return;
      }
      for (const node of block.content) {
        expect(node.type).toBe('text');
        if (node.type === 'text') {
          expect(node.marks).toBeUndefined();
        }
      }
    }
    const text = result.value.content
      .flatMap((block) => (block.type === 'paragraph' ? block.content : []))
      .map((node) => (node.type === 'text' ? node.text : ''))
      .join('');
    expect(text).toContain('the docs');
    expect(text).toContain('Footnote body.');
  });

  it('keeps later headings when a section body opens a raw HTML block', () => {
    const result = markdownToAdf(
      '## Goal\n\n\\<!--\n\n## Background\n\n\\<script>\n\n## Scope\n\nText.',
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const headings = result.value.content.filter((node) => node.type === 'heading');
    expect(headings).toHaveLength(3);
  });

  it('does not turn escaped rules, ordered markers or task markers into structure', () => {
    const result = markdownToAdf(
      'Intro\n\\___\n1\\) forged\n\n- \\[ ] forged task\n- \\[x] forged done\n\n## Checks\n\n- [ ] real task',
    );
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const types = result.value.content.map((node) => node.type);
    expect(types).not.toContain('rule');
    expect(types).not.toContain('orderedList');
    expect(types.filter((type) => type === 'taskList')).toHaveLength(1);
  });
});

describe('spike ticket golden file', () => {
  const markdownUrl = new URL('./spike-ticket.md', import.meta.url);
  const goldenUrl = new URL('./spike-ticket.adf.json', import.meta.url);

  it('converts the spike ticket Markdown to the committed document deterministically', () => {
    const markdown = readFileSync(markdownUrl, 'utf8');
    const first = markdownToAdf(markdown);
    const second = markdownToAdf(markdown);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    const serialized = `${JSON.stringify(first.value, null, 2)}\n`;
    expect(`${JSON.stringify(second.value, null, 2)}\n`).toBe(serialized);
    if (process.env['UPDATE_GOLDEN'] === '1') {
      writeFileSync(goldenUrl, serialized, 'utf8');
      return;
    }
    expect(serialized).toBe(readFileSync(goldenUrl, 'utf8'));
  });
});
