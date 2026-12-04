// SPDX-License-Identifier: Apache-2.0
// Typed BookAst, normalisation and content hashing for the book compiler.

import { canonicalJson, ok, sha256Hex, type AppError, type Result } from '@ambrosio/kernel';
import {
  BOOK_KINDS,
  BOOK_NODE_KINDS,
  BOOK_SHELVES,
  BookAstSchema,
  compileValidator,
  type BookKind,
  type BookNodeKind,
  type BookShelf,
} from '@ambrosio/schemas';

export { BOOK_KINDS, BOOK_NODE_KINDS, BOOK_SHELVES };
export type { BookKind, BookNodeKind, BookShelf };

export type Inline =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string }
  | { readonly kind: 'emphasis' | 'strong'; readonly children: readonly Inline[] }
  | { readonly kind: 'link'; readonly href: string; readonly children: readonly Inline[] }
  | { readonly kind: 'cite'; readonly unitKey: string; readonly revision: number };

export type BookFrontmatter = {
  readonly slug: string;
  readonly title: string;
  readonly shelf: BookShelf;
  readonly collections: readonly string[];
  readonly tags: readonly string[];
  readonly book_kind: BookKind;
  readonly current_rev: number;
};

export type CalloutTone = 'note' | 'warning' | 'tip';
export type TierLabel = 'T1' | 'T2' | 'T3';
export type QaAuthor = 'owner' | 'agent';

export type Block =
  | {
      readonly kind: 'heading';
      readonly depth: 2 | 3 | 4 | 5 | 6;
      readonly children: readonly Inline[];
    }
  | { readonly kind: 'paragraph'; readonly children: readonly Inline[] }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly items: readonly (readonly Inline[])[];
    }
  | { readonly kind: 'code_block'; readonly lang: string | null; readonly value: string }
  | {
      readonly kind: 'table';
      readonly header: readonly (readonly Inline[])[];
      readonly rows: readonly (readonly (readonly Inline[])[])[];
    }
  | {
      readonly kind: 'callout';
      readonly tone: CalloutTone;
      readonly title: string;
      readonly children: readonly Block[];
    }
  | {
      readonly kind: 'claim_cite';
      readonly unitKey: string;
      readonly revision: number;
      readonly quote: string;
    }
  | {
      readonly kind: 'qa_thread';
      readonly anchor: string;
      readonly entries: readonly { readonly author: QaAuthor; readonly text: string }[];
    }
  | {
      readonly kind: 'quiz_card';
      readonly prompt: string;
      readonly answer: string;
      readonly cardRef: string | null;
    }
  | { readonly kind: 'tier_block'; readonly tier: TierLabel; readonly children: readonly Block[] };

export type Chapter = {
  readonly kind: 'chapter';
  readonly title: string;
  readonly children: readonly Block[];
};

export type BookAst = {
  readonly kind: 'book';
  readonly frontmatter: BookFrontmatter;
  readonly children: readonly Chapter[];
};

const bookAstValidator = compileValidator(BookAstSchema);

/** Returns true when the value is a structurally valid BookAst. */
export function isBookAst(value: unknown): value is BookAst {
  return bookAstValidator.check(value);
}

function normalizeInlines(inlines: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const inline of inlines) {
    switch (inline.kind) {
      case 'text': {
        if (inline.value === '') {
          break;
        }
        const last = out[out.length - 1];
        if (last !== undefined && last.kind === 'text') {
          out[out.length - 1] = { kind: 'text', value: last.value + inline.value };
        } else {
          out.push({ kind: 'text', value: inline.value });
        }
        break;
      }
      case 'code':
        out.push({ kind: 'code', value: inline.value });
        break;
      case 'emphasis':
      case 'strong':
        out.push({ kind: inline.kind, children: normalizeInlines(inline.children) });
        break;
      case 'link':
        out.push({ kind: 'link', href: inline.href, children: normalizeInlines(inline.children) });
        break;
      case 'cite':
        out.push({ kind: 'cite', unitKey: inline.unitKey, revision: inline.revision });
        break;
    }
  }
  return out;
}

function trimBlockEnd(inlines: Inline[]): Inline[] {
  const last = inlines[inlines.length - 1];
  if (last === undefined || last.kind !== 'text') {
    return inlines;
  }
  const trimmed = last.value.trimEnd();
  const head = inlines.slice(0, -1);
  return trimmed === '' ? head : [...head, { kind: 'text', value: trimmed }];
}

function normalizeRun(inlines: readonly Inline[]): readonly Inline[] {
  return trimBlockEnd(normalizeInlines(inlines));
}

function normalizeBlock(block: Block): Block {
  switch (block.kind) {
    case 'heading':
      return { kind: 'heading', depth: block.depth, children: normalizeRun(block.children) };
    case 'paragraph':
      return { kind: 'paragraph', children: normalizeRun(block.children) };
    case 'list':
      return {
        kind: 'list',
        ordered: block.ordered,
        items: block.items.map((item) => normalizeRun(item)),
      };
    case 'table':
      return {
        kind: 'table',
        header: block.header.map((cell) => normalizeRun(cell)),
        rows: block.rows.map((row) => row.map((cell) => normalizeRun(cell))),
      };
    case 'callout':
      return {
        kind: 'callout',
        tone: block.tone,
        title: block.title,
        children: block.children.map(normalizeBlock),
      };
    case 'tier_block':
      return { kind: 'tier_block', tier: block.tier, children: block.children.map(normalizeBlock) };
    case 'code_block':
      return block.lang === '' ? { kind: 'code_block', lang: null, value: block.value } : block;
    case 'claim_cite':
    case 'qa_thread':
    case 'quiz_card':
      return block;
  }
}

/** Merges adjacent text, drops empty text and trims trailing whitespace at block ends. */
export function normalizeBookAst(ast: BookAst): BookAst {
  return {
    kind: 'book',
    frontmatter: ast.frontmatter,
    children: ast.children.map((chapter) => ({
      kind: 'chapter',
      title: chapter.title,
      children: chapter.children.map(normalizeBlock),
    })),
  };
}

/** Content hash of the normalised tree; round trips preserve it. */
export function bookAstHash(ast: BookAst): string {
  return sha256Hex(canonicalJson(normalizeBookAst(ast)));
}

/** Validates an unknown value against the BookAst schema and returns the typed, normalised tree. */
export function validateBookAst(value: unknown): Result<BookAst, AppError> {
  const checked = bookAstValidator.validate(value);
  if (!checked.ok) {
    return checked;
  }
  return ok(normalizeBookAst(checked.value as BookAst));
}
