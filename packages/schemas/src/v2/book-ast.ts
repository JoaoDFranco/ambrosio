// SPDX-License-Identifier: Apache-2.0
// Book AST: the canonical structured form of a library book shared by Markdown and HTML codecs.

import { Type, type Static, type TSchema } from '@sinclair/typebox';

const objectOptions = { additionalProperties: false as const };

export const BOOK_NODE_KINDS = [
  'book',
  'chapter',
  'heading',
  'paragraph',
  'list',
  'code_block',
  'table',
  'callout',
  'claim_cite',
  'qa_thread',
  'quiz_card',
  'tier_block',
] as const;
export type BookNodeKind = (typeof BOOK_NODE_KINDS)[number];

export const BOOK_SHELVES = [
  'Architecture & Systems',
  'Study & Mastery',
  'Data & Schemas',
  'Runbooks & Ops',
  'Interviews & Rubrics',
  'Specifications & RFCs',
] as const;
export type BookShelf = (typeof BOOK_SHELVES)[number];

export const BOOK_KINDS = ['study', 'reference', 'transfer', 'runbook', 'rubric', 'spec', 'explainer'] as const;
export type BookKind = (typeof BOOK_KINDS)[number];

export const BOOK_TAG_PATTERN = '^[a-z0-9-]+(:[a-z0-9-]+)*$';
export const BOOK_SLUG_PATTERN = '^[a-z0-9]+(-[a-z0-9]+)*$';

export const BookTagSchema = Type.String({ pattern: BOOK_TAG_PATTERN });

export const BookFrontmatterSchema = Type.Object(
  {
    slug: Type.String({ pattern: BOOK_SLUG_PATTERN }),
    title: Type.String({ minLength: 1 }),
    shelf: Type.Union(BOOK_SHELVES.map((value) => Type.Literal(value))),
    collections: Type.Array(Type.String({ minLength: 1 })),
    tags: Type.Array(BookTagSchema),
    book_kind: Type.Union(BOOK_KINDS.map((value) => Type.Literal(value))),
    current_rev: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type BookFrontmatterShape = Static<typeof BookFrontmatterSchema>;

export const BookInlineSchema: TSchema = Type.Recursive(
  (self) =>
    Type.Union([
      Type.Object({ kind: Type.Literal('text'), value: Type.String() }, objectOptions),
      Type.Object({ kind: Type.Literal('code'), value: Type.String() }, objectOptions),
      Type.Object({ kind: Type.Literal('emphasis'), children: Type.Array(self) }, objectOptions),
      Type.Object({ kind: Type.Literal('strong'), children: Type.Array(self) }, objectOptions),
      Type.Object(
        { kind: Type.Literal('link'), href: Type.String(), children: Type.Array(self) },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('cite'),
          unitKey: Type.String({ minLength: 1 }),
          revision: Type.Integer({ minimum: 0 }),
        },
        objectOptions,
      ),
    ]),
  { $id: 'BookInlineNode' },
);

const InlineRun = Type.Array(BookInlineSchema);

export const BookBlockSchema: TSchema = Type.Recursive(
  (self) =>
    Type.Union([
      Type.Object(
        {
          kind: Type.Literal('heading'),
          depth: Type.Integer({ minimum: 2, maximum: 6 }),
          children: InlineRun,
        },
        objectOptions,
      ),
      Type.Object({ kind: Type.Literal('paragraph'), children: InlineRun }, objectOptions),
      Type.Object(
        { kind: Type.Literal('list'), ordered: Type.Boolean(), items: Type.Array(InlineRun) },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('code_block'),
          lang: Type.Union([Type.String(), Type.Null()]),
          value: Type.String(),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('table'),
          header: Type.Array(InlineRun),
          rows: Type.Array(Type.Array(InlineRun)),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('callout'),
          tone: Type.Union([Type.Literal('note'), Type.Literal('warning'), Type.Literal('tip')]),
          title: Type.String(),
          children: Type.Array(self),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('claim_cite'),
          unitKey: Type.String({ minLength: 1 }),
          revision: Type.Integer({ minimum: 0 }),
          quote: Type.String(),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('qa_thread'),
          anchor: Type.String(),
          entries: Type.Array(
            Type.Object(
              {
                author: Type.Union([Type.Literal('owner'), Type.Literal('agent')]),
                text: Type.String(),
              },
              objectOptions,
            ),
          ),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('quiz_card'),
          prompt: Type.String(),
          answer: Type.String(),
          cardRef: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
        },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('tier_block'),
          tier: Type.Union([Type.Literal('T1'), Type.Literal('T2'), Type.Literal('T3')]),
          children: Type.Array(self),
        },
        objectOptions,
      ),
    ]),
  { $id: 'BookBlockNode' },
);

export const BookChapterSchema = Type.Object(
  {
    kind: Type.Literal('chapter'),
    title: Type.String(),
    children: Type.Array(BookBlockSchema),
  },
  objectOptions,
);

export const BookAstSchema: TSchema = Type.Object(
  {
    kind: Type.Literal('book'),
    frontmatter: BookFrontmatterSchema,
    children: Type.Array(BookChapterSchema),
  },
  objectOptions,
);
