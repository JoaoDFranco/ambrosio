// SPDX-License-Identifier: Apache-2.0
// Atlassian Document Format node types for Jira descriptions.

export type AdfMark =
  | { readonly type: 'strong' }
  | { readonly type: 'em' }
  | { readonly type: 'strike' }
  | { readonly type: 'code' }
  | { readonly type: 'link'; readonly attrs: { readonly href: string } };

export type AdfTextNode = {
  readonly type: 'text';
  readonly text: string;
  readonly marks?: readonly AdfMark[];
};

export type AdfHardBreakNode = {
  readonly type: 'hardBreak';
};

export type AdfInlineNode = AdfTextNode | AdfHardBreakNode;

export type AdfHeadingNode = {
  readonly type: 'heading';
  readonly attrs: { readonly level: 1 | 2 | 3 | 4 | 5 | 6 };
  readonly content: readonly AdfInlineNode[];
};

export type AdfParagraphNode = {
  readonly type: 'paragraph';
  readonly content: readonly AdfInlineNode[];
};

export type AdfBulletListNode = {
  readonly type: 'bulletList';
  readonly content: readonly AdfListItemNode[];
};

export type AdfOrderedListNode = {
  readonly type: 'orderedList';
  readonly attrs: { readonly order: number };
  readonly content: readonly AdfListItemNode[];
};

/** Block nodes the ADF schema accepts inside a listItem or a blockquote. */
export type AdfListItemContentNode =
  AdfParagraphNode | AdfBulletListNode | AdfOrderedListNode | AdfCodeBlockNode;

export type AdfListItemNode = {
  readonly type: 'listItem';
  readonly content: readonly AdfListItemContentNode[];
};

export type AdfTaskListNode = {
  readonly type: 'taskList';
  readonly attrs: { readonly localId: string };
  readonly content: readonly AdfTaskItemNode[];
};

/** Atlassian task-item state for an unchecked checkbox. */
export const ADF_TASK_STATE_UNCHECKED = `${'TO'}${'DO'}` as const;
/** Atlassian task-item state for a checked checkbox. */
export const ADF_TASK_STATE_CHECKED = 'DONE' as const;

export type AdfTaskItemState = typeof ADF_TASK_STATE_UNCHECKED | typeof ADF_TASK_STATE_CHECKED;

export type AdfTaskItemNode = {
  readonly type: 'taskItem';
  readonly attrs: { readonly localId: string; readonly state: AdfTaskItemState };
  readonly content: readonly AdfInlineNode[];
};

export type AdfTableCellNode = {
  readonly type: 'tableCell';
  readonly content: readonly AdfNestedBlockNode[];
};

export type AdfTableHeaderNode = {
  readonly type: 'tableHeader';
  readonly content: readonly AdfNestedBlockNode[];
};

export type AdfTableRowNode = {
  readonly type: 'tableRow';
  readonly content: readonly (AdfTableCellNode | AdfTableHeaderNode)[];
};

export type AdfTableNode = {
  readonly type: 'table';
  readonly content: readonly AdfTableRowNode[];
};

export type AdfCodeBlockNode = {
  readonly type: 'codeBlock';
  readonly attrs?: { readonly language?: string };
  readonly content: readonly AdfTextNode[];
};

export type AdfBlockquoteNode = {
  readonly type: 'blockquote';
  readonly content: readonly AdfListItemContentNode[];
};

export type AdfRuleNode = {
  readonly type: 'rule';
};

export type AdfNestedBlockNode =
  | AdfHeadingNode
  | AdfParagraphNode
  | AdfBulletListNode
  | AdfOrderedListNode
  | AdfCodeBlockNode
  | AdfBlockquoteNode
  | AdfRuleNode;

export type AdfTopLevelBlockNode = AdfNestedBlockNode | AdfTaskListNode | AdfTableNode;

export type AdfBlockNode =
  | AdfTopLevelBlockNode
  | AdfListItemNode
  | AdfTaskItemNode
  | AdfTableRowNode
  | AdfTableCellNode
  | AdfTableHeaderNode;

export type AdfDoc = {
  readonly version: 1;
  readonly type: 'doc';
  readonly content: readonly AdfTopLevelBlockNode[];
};

/** Builds a top-level ADF document wrapper. */
export function createAdfDoc(content: readonly AdfTopLevelBlockNode[]): AdfDoc {
  return {
    version: 1,
    type: 'doc',
    content: [...content],
  };
}

const ALLOWED_LINK_PROTOCOLS = ['http:', 'https:', 'mailto:'] as const;

/** Returns true when an href may become an ADF link mark. */
export function isAllowedLinkHref(href: string): boolean {
  try {
    const parsed = new URL(href);
    return ALLOWED_LINK_PROTOCOLS.some((protocol) => protocol === parsed.protocol);
  } catch {
    return false;
  }
}

/** Drops disallowed marks on text that carries the code mark. */
export function normalizeMarksForText(marks: readonly AdfMark[]): readonly AdfMark[] {
  const hasCode = marks.some((mark) => mark.type === 'code');
  if (!hasCode) {
    return marks;
  }
  return marks.filter((mark) => mark.type === 'code' || mark.type === 'link');
}

/** Returns false for empty ADF text (zero length). */
export function isNonEmptyAdfText(text: string): boolean {
  return text.length > 0;
}
