// SPDX-License-Identifier: Apache-2.0
// Explainer document message. Typed blocks only; raw HTML is allowed only when freeform is true.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, IdSchema, RepoNameSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

const CitesSchema = Type.Array(Type.String(), { minItems: 1 });

export const EXPLAINER_SUBJECT_KINDS = ['pr', 'unit', 'file', 'symbol', 'chat'] as const;
export type ExplainerSubjectKind = (typeof EXPLAINER_SUBJECT_KINDS)[number];
const ExplainerSubjectKindSchema = Type.Union(
  EXPLAINER_SUBJECT_KINDS.map((value) => Type.Literal(value)),
);

const ExplainerSubjectSchema = Type.Object(
  {
    kind: ExplainerSubjectKindSchema,
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type ExplainerSubject = Static<typeof ExplainerSubjectSchema>;

const LineRangeSchema = Type.Tuple([Type.Integer({ minimum: 1 }), Type.Integer({ minimum: 1 })]);

const ExplainerBlockHeading = Type.Object(
  {
    type: Type.Literal('heading'),
    level: Type.Integer({ minimum: 1, maximum: 6 }),
    text: Type.String(),
  },
  objectOptions,
);

const ExplainerBlockParagraph = Type.Object(
  {
    type: Type.Literal('paragraph'),
    text: Type.String(),
  },
  objectOptions,
);

const ExplainerBlockSummary = Type.Object(
  {
    type: Type.Literal('summary'),
    text: Type.String(),
    cites: CitesSchema,
  },
  objectOptions,
);

const ExplainerBlockCallout = Type.Object(
  {
    type: Type.Literal('callout'),
    text: Type.String(),
  },
  objectOptions,
);

const ExplainerBlockList = Type.Object(
  {
    type: Type.Literal('list'),
    ordered: Type.Boolean(),
    items: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);

const ExplainerBlockTable = Type.Object(
  {
    type: Type.Literal('table'),
    headers: Type.Array(Type.String()),
    rows: Type.Array(Type.Array(Type.String())),
  },
  objectOptions,
);

const ExplainerBlockCode = Type.Object(
  {
    type: Type.Literal('code'),
    repo: RepoNameSchema,
    path: Type.String({ minLength: 1 }),
    sha: GitShaSchema,
    lines: LineRangeSchema,
  },
  objectOptions,
);

const ExplainerBlockDiagram = Type.Object(
  {
    type: Type.Literal('diagram'),
    format: Type.Union([Type.Literal('mermaid'), Type.Literal('graph')]),
    source: Type.String(),
    cites: CitesSchema,
  },
  objectOptions,
);

const DataFlowStepSchema = Type.Object(
  {
    label: Type.String(),
    detail: Type.String(),
  },
  objectOptions,
);

const ExplainerBlockDataFlow = Type.Object(
  {
    type: Type.Literal('data-flow'),
    steps: Type.Array(DataFlowStepSchema, { minItems: 1 }),
  },
  objectOptions,
);

const TimelineEventSchema = Type.Object(
  {
    when: Type.String(),
    label: Type.String(),
  },
  objectOptions,
);

const ExplainerBlockTimeline = Type.Object(
  {
    type: Type.Literal('timeline'),
    events: Type.Array(TimelineEventSchema, { minItems: 1 }),
  },
  objectOptions,
);

const ExplainerBlockComparison = Type.Object(
  {
    type: Type.Literal('comparison'),
    columns: Type.Tuple([Type.String(), Type.String()]),
    rows: Type.Array(Type.Tuple([Type.String(), Type.String()])),
  },
  objectOptions,
);

const ExplainerBlockCheck = Type.Object(
  {
    type: Type.Literal('check'),
    question: Type.String(),
    answerCites: CitesSchema,
  },
  objectOptions,
);

export const EXPLAINER_BLOCK_TYPES = [
  'heading',
  'paragraph',
  'summary',
  'callout',
  'list',
  'table',
  'code',
  'diagram',
  'data-flow',
  'timeline',
  'comparison',
  'check',
] as const;
export type ExplainerBlockType = (typeof EXPLAINER_BLOCK_TYPES)[number];

export const ExplainerBlock = Type.Union([
  ExplainerBlockHeading,
  ExplainerBlockParagraph,
  ExplainerBlockSummary,
  ExplainerBlockCallout,
  ExplainerBlockList,
  ExplainerBlockTable,
  ExplainerBlockCode,
  ExplainerBlockDiagram,
  ExplainerBlockDataFlow,
  ExplainerBlockTimeline,
  ExplainerBlockComparison,
  ExplainerBlockCheck,
]);
export type ExplainerBlock = Static<typeof ExplainerBlock>;

const explainerDocumentCore = {
  explainerId: IdSchema,
  subject: ExplainerSubjectSchema,
  blocks: Type.Array(ExplainerBlock),
};

export const ExplainerDocument = Type.Union([
  Type.Object(
    {
      ...explainerDocumentCore,
      freeform: Type.Literal(false),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...explainerDocumentCore,
      freeform: Type.Literal(true),
      html: Type.String(),
    },
    objectOptions,
  ),
]);
export type ExplainerDocument = Static<typeof ExplainerDocument>;
