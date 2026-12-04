// SPDX-License-Identifier: Apache-2.0
// Provider-neutral ticket model: provider ids, issues, boards, iterations, drafts, patches and
// operations. Vendor-specific details live in adapters, never in these shapes.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, Sha256RefSchema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

/** Provider ids are opaque strings declared by their adapters; core never spells vendor ids. */
export const TicketProviderIdSchema = Type.String({ pattern: '^[a-z][a-z0-9_-]{1,31}$' });
export type TicketProviderId = Static<typeof TicketProviderIdSchema>;

export const BUILTIN_TICKET_PROVIDERS = ['none', 'local_md'] as const;
export type BuiltinTicketProvider = (typeof BUILTIN_TICKET_PROVIDERS)[number];

export const TicketProviderCapabilitiesSchema = Type.Object(
  {
    boards: Type.Boolean(),
    iterations: Type.Boolean(),
    publish: Type.Boolean(),
    search: Type.Boolean(),
  },
  objectOptions,
);
export type TicketProviderCapabilities = Static<typeof TicketProviderCapabilitiesSchema>;

export const TicketProviderDescriptorSchema = Type.Object(
  {
    id: TicketProviderIdSchema,
    label: Type.String({ minLength: 1 }),
    capabilities: TicketProviderCapabilitiesSchema,
  },
  objectOptions,
);
export type TicketProviderDescriptor = Static<typeof TicketProviderDescriptorSchema>;

export const TICKET_STATUS_CATEGORIES = [
  'todo',
  'in_progress',
  'review',
  'done',
  'canceled',
] as const;
export type TicketStatusCategory = (typeof TICKET_STATUS_CATEGORIES)[number];
export const TicketStatusCategorySchema = Type.Union(
  TICKET_STATUS_CATEGORIES.map((value) => Type.Literal(value)),
);

export const TicketIterationSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    state: Type.Union([Type.Literal('active'), Type.Literal('future'), Type.Literal('closed')]),
  },
  objectOptions,
);
export type TicketIteration = Static<typeof TicketIterationSchema>;

export const TicketBoardSummarySchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    kind: Type.Union([
      Type.Literal('scrum'),
      Type.Literal('kanban'),
      Type.Literal('list'),
      Type.Literal('none'),
    ]),
    containers: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type TicketBoardSummary = Static<typeof TicketBoardSummarySchema>;

export const TicketIssueSchema = Type.Object(
  {
    provider: TicketProviderIdSchema,
    externalId: Type.String({ minLength: 1 }),
    externalKey: Type.String({ minLength: 1 }),
    url: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    kind: Type.String({ minLength: 1 }),
    title: Type.String(),
    statusCategory: TicketStatusCategorySchema,
    providerStatus: Type.String(),
    parentKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    labels: Type.Array(Type.String()),
    assignee: Type.Union([Type.String(), Type.Null()]),
    iteration: Type.Union([TicketIterationSchema, Type.Null()]),
    renderedBodyMd: Type.String(),
    updatedAt: Iso8601Schema,
    providerMeta: Type.Record(Type.String(), Type.Unknown()),
  },
  objectOptions,
);
export type TicketIssue = Static<typeof TicketIssueSchema>;

export const TicketCommentSchema = Type.Object(
  {
    provider: TicketProviderIdSchema,
    externalId: Type.String({ minLength: 1 }),
    issueKey: Type.String({ minLength: 1 }),
    author: Type.Union([Type.String(), Type.Null()]),
    createdAt: Iso8601Schema,
    bodyMd: Type.String(),
  },
  objectOptions,
);
export type TicketComment = Static<typeof TicketCommentSchema>;

export const TicketFieldDescriptorSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    required: Type.Boolean(),
    schemaType: Type.String(),
    allowedValues: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);
export type TicketFieldDescriptor = Static<typeof TicketFieldDescriptorSchema>;

export const TicketFieldMapSchema = Type.Object(
  {
    provider: TicketProviderIdSchema,
    container: Type.String({ minLength: 1 }),
    kind: Type.String({ minLength: 1 }),
    fields: Type.Array(TicketFieldDescriptorSchema),
    fetchedAt: Iso8601Schema,
  },
  objectOptions,
);
export type TicketFieldMap = Static<typeof TicketFieldMapSchema>;

export const TICKET_OPERATION_STATUSES = [
  'pending',
  'in_flight',
  'succeeded',
  'failed',
  'unknown',
] as const;
export type TicketOperationStatusValue = (typeof TICKET_OPERATION_STATUSES)[number];
export const TicketOperationStatusValueSchema = Type.Union(
  TICKET_OPERATION_STATUSES.map((value) => Type.Literal(value)),
);

export const TICKET_OPERATION_STEPS = [
  'create',
  'link_parent',
  'place',
  'verify',
  'update',
  'transition',
  'comment',
] as const;
export type TicketOperationStepValue = (typeof TICKET_OPERATION_STEPS)[number];
export const TicketOperationStepSchema = Type.Union(
  TICKET_OPERATION_STEPS.map((value) => Type.Literal(value)),
);

export const TicketOperationSchema = Type.Object(
  {
    id: UuidSchema,
    projectId: UuidSchema,
    provider: TicketProviderIdSchema,
    planId: Type.Union([UuidSchema, Type.Null()]),
    draftId: Type.Union([UuidSchema, Type.Null()]),
    opKind: Type.Union([
      Type.Literal('create'),
      Type.Literal('update'),
      Type.Literal('transition'),
      Type.Literal('comment'),
    ]),
    step: TicketOperationStepSchema,
    targetKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    idempotencyKey: Type.String({ minLength: 1 }),
    payloadHash: Sha256RefSchema,
    status: TicketOperationStatusValueSchema,
    attempts: Type.Integer({ minimum: 0 }),
    approvalId: Type.Union([UuidSchema, Type.Null()]),
    executedAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);
export type TicketOperation = Static<typeof TicketOperationSchema>;

export const CanonicalTicketQuerySchema = Type.Object(
  {
    container: Type.Optional(Type.String({ minLength: 1 })),
    keys: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 100 })),
    parentKey: Type.Optional(Type.String({ minLength: 1 })),
    statusCategories: Type.Optional(Type.Array(TicketStatusCategorySchema)),
    labels: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    text: Type.Optional(Type.String({ maxLength: 200 })),
    updatedSince: Type.Optional(Iso8601Schema),
    iterationId: Type.Optional(Type.String({ minLength: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    cursor: Type.Optional(Type.String({ minLength: 1 })),
  },
  { ...objectOptions, minProperties: 1 },
);
export type CanonicalTicketQuery = Static<typeof CanonicalTicketQuerySchema>;

export const TicketDraftSchema = Type.Object(
  {
    provider: TicketProviderIdSchema,
    container: Type.String({ minLength: 1 }),
    kind: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1, maxLength: 255 }),
    bodyMd: Type.String(),
    labels: Type.Array(Type.String()),
    parentKey: Type.Optional(Type.String({ minLength: 1 })),
    iterationId: Type.Optional(Type.String({ minLength: 1 })),
    fields: Type.Record(Type.String(), Type.Unknown()),
  },
  objectOptions,
);
export type TicketDraft = Static<typeof TicketDraftSchema>;

export const TicketPlacementSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal('iteration'), iterationId: Type.String({ minLength: 1 }) },
    objectOptions,
  ),
  Type.Object({ kind: Type.Literal('backlog') }, objectOptions),
]);
export type TicketPlacement = Static<typeof TicketPlacementSchema>;

export const TicketPatchSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    bodyMd: Type.Optional(Type.String()),
    labels: Type.Optional(Type.Array(Type.String())),
    fields: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    placement: Type.Optional(TicketPlacementSchema),
  },
  { ...objectOptions, minProperties: 1 },
);
export type TicketPatch = Static<typeof TicketPatchSchema>;

export const TicketTransitionSchema = Type.Object(
  {
    toCategory: TicketStatusCategorySchema,
    providerTransitionId: Type.Optional(Type.String({ minLength: 1 })),
    /** Revision the transition was planned against; the provider refuses when it moved. */
    baseRev: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Integer()])),
  },
  objectOptions,
);
export type TicketTransition = Static<typeof TicketTransitionSchema>;

export const TicketPreviewCitationSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('ku'), Type.Literal('code'), Type.Literal('source')]),
    ref: Type.String({ minLength: 1 }),
    label: Type.String({ minLength: 1 }),
    uri: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type TicketPreviewCitation = Static<typeof TicketPreviewCitationSchema>;
