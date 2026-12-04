// SPDX-License-Identifier: Apache-2.0
// Ticket Studio and provider lookup API DTOs with the tickets route table.

import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { TicketSpec } from '../messages/ticket-spec';
import {
  TicketBoardSummarySchema,
  TicketIterationSchema,
  TicketOperationStatusValueSchema,
  TicketPreviewCitationSchema,
} from '../v2/ticket-provider-schemas';
import {
  CursorPage,
  Iso8601Schema,
  NamespacedKeySchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  SemVerSchema,
  Sha256RefSchema,
  UnitRefSchema,
  UuidSchema,
} from '../common';
import { AgentEvent } from '../runtime/agent-events';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

export const TICKET_DRAFT_STATUSES = [
  'draft',
  'validated',
  'publishing',
  'published',
  'failed',
  'abandoned',
] as const;
export type TicketDraftStatus = (typeof TICKET_DRAFT_STATUSES)[number];
const TicketDraftStatusSchema = Type.Union(
  TICKET_DRAFT_STATUSES.map((value) => Type.Literal(value)),
);

export const FlavourListResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          profile: Type.String({ minLength: 1 }),
          active: Type.Boolean(),
          flavours: Type.Array(
            Type.Object(
              {
                key: NamespacedKeySchema,
                version: SemVerSchema,
                title: Type.String({ minLength: 1 }),
                issueType: Type.Optional(Type.String({ minLength: 1 })),
                defaultWorkflow: Type.Optional(Type.String({ minLength: 1 })),
              },
              objectOptions,
            ),
          ),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type FlavourListResponse = Static<typeof FlavourListResponse>;

export const CreateTicketDraftRequest = Type.Object(
  {
    flavourKey: NamespacedKeySchema,
    site: Type.String({ minLength: 1 }),
    project: Type.String({ minLength: 1 }),
    parentEpicKey: Type.Optional(Type.String({ minLength: 1 })),
    parentDraftId: Type.Optional(UuidSchema),
    intent: Type.Optional(Type.String()),
    links: Type.Optional(Type.Array(Type.String())),
    unitRefs: Type.Optional(Type.Array(UnitRefSchema)),
    codePointers: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  objectOptions,
);
export type CreateTicketDraftRequest = Static<typeof CreateTicketDraftRequest>;

export const ListTicketDraftsQuery = PageQuerySchema;
export type ListTicketDraftsQuery = Static<typeof ListTicketDraftsQuery>;

const TicketDraftSummarySchema = Type.Object(
  {
    id: UuidSchema,
    status: TicketDraftStatusSchema,
    flavourKey: NamespacedKeySchema,
    title: Type.String({ minLength: 1 }),
    flavourVersion: SemVerSchema,
    parentDraftId: Type.Union([UuidSchema, Type.Null()]),
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);

export const TicketDraftResponse = Type.Object(
  {
    id: UuidSchema,
    status: TicketDraftStatusSchema,
    flavourKey: NamespacedKeySchema,
    flavourVersion: SemVerSchema,
    site: Type.String({ minLength: 1 }),
    project: Type.String({ minLength: 1 }),
    parentDraftId: Type.Union([UuidSchema, Type.Null()]),
    childDraftIds: Type.Array(UuidSchema),
    issueKey: Type.Optional(Type.String({ minLength: 1 })),
    spec: TicketSpec,
    createdAt: Iso8601Schema,
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);
export type TicketDraftResponse = Static<typeof TicketDraftResponse>;

export const TicketDraftListResponse = CursorPage(TicketDraftSummarySchema);
export type TicketDraftListResponse = Static<typeof TicketDraftListResponse>;

export const TicketDraftParams = Type.Object({ id: UuidSchema }, objectOptions);
export type TicketDraftParams = Static<typeof TicketDraftParams>;

export const TicketDraftPreviewQuery = Type.Object(
  {
    boardId: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type TicketDraftPreviewQuery = Static<typeof TicketDraftPreviewQuery>;

export const InterviewTicketDraftRequest = Type.Object(
  {
    message: Type.String({ minLength: 1 }),
    turnId: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  objectOptions,
);
export type InterviewTicketDraftRequest = Static<typeof InterviewTicketDraftRequest>;

const TicketValidationRuleSchema = Type.Object(
  {
    rule: Type.String({ minLength: 1 }),
    passed: Type.Boolean(),
    message: Type.String(),
    section: Type.Optional(Type.String({ minLength: 1 })),
    severity: Type.Optional(
      Type.Union([Type.Literal('error'), Type.Literal('warning'), Type.Literal('info')]),
    ),
    splitProposal: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);

export const TicketValidationResponse = Type.Object(
  {
    flavour: Type.String({ minLength: 1 }),
    specHash: Sha256RefSchema,
    results: Type.Array(TicketValidationRuleSchema),
    ready: Type.Boolean(),
  },
  objectOptions,
);
export type TicketValidationResponse = Static<typeof TicketValidationResponse>;

export const TicketPlacementChoice = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('sprint'),
      boardId: Type.String({ minLength: 1 }),
      sprintId: Type.String({ minLength: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('backlog'),
      boardId: Type.String({ minLength: 1 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('kanban'),
      boardId: Type.String({ minLength: 1 }),
      confirmNoSprint: Type.Literal(true),
    },
    objectOptions,
  ),
]);
export type TicketPlacementChoice = Static<typeof TicketPlacementChoice>;

const TicketPreviewPlacementPlanSchema = Type.Object(
  {
    draftId: UuidSchema,
    choice: Type.Union([Type.Literal('pending'), TicketPlacementChoice]),
  },
  objectOptions,
);

const TicketPreviewBoardUseSchema = Type.Object(
  {
    kind: Type.Literal('use'),
    boardId: Type.String({ minLength: 1 }),
    boardName: Type.String({ minLength: 1 }),
    boardType: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const TicketPreviewBoardAskSchema = Type.Object(
  {
    kind: Type.Literal('ask'),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const TicketPreviewBoardResolution = Type.Union([
  TicketPreviewBoardUseSchema,
  TicketPreviewBoardAskSchema,
]);
export type TicketPreviewBoardResolution = Static<typeof TicketPreviewBoardResolution>;

export const TicketPreviewBoardFilter = Type.Object(
  {
    checkedBoardId: Type.Optional(Type.String({ minLength: 1 })),
    mismatch: Type.Union([Type.Null(), Type.String({ minLength: 1 })]),
  },
  objectOptions,
);
export type TicketPreviewBoardFilter = Static<typeof TicketPreviewBoardFilter>;

export const TicketPreviewResponse = Type.Object(
  {
    markdown: Type.String(),
    providerBody: Type.Unknown(),
    fieldMap: Type.Record(Type.String(), Type.Unknown()),
    parent: Type.Union([
      Type.Null(),
      Type.Object(
        {
          issueKey: Type.String({ minLength: 1 }),
          draftId: Type.Optional(UuidSchema),
        },
        objectOptions,
      ),
    ]),
    payload: Type.Unknown(),
    payloadHash: Sha256RefSchema,
    boardResolution: Type.Optional(TicketPreviewBoardResolution),
    boardFilter: Type.Optional(TicketPreviewBoardFilter),
    allowBacklog: Type.Optional(Type.Boolean()),
    placementPlan: Type.Array(TicketPreviewPlacementPlanSchema),
    iterationOptions: Type.Array(TicketIterationSchema),
    citations: Type.Array(TicketPreviewCitationSchema),
  },
  objectOptions,
);
export type TicketPreviewResponse = Static<typeof TicketPreviewResponse>;

const PublishPlacementSchema = Type.Union([
  TicketPlacementChoice,
  Type.Object(
    {
      mode: Type.Literal('per-ticket'),
      choices: Type.Record(UuidSchema, TicketPlacementChoice),
    },
    objectOptions,
  ),
  Type.Object(
    {
      mode: Type.Literal('all'),
      choice: TicketPlacementChoice,
    },
    objectOptions,
  ),
]);

const PublishRecoveryConfirmationSchema = Type.Object(
  {
    operationId: UuidSchema,
    issueKey: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const PublishTicketDraftRequest = Type.Object(
  {
    payloadHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
    placeApprovalId: Type.Optional(UuidSchema),
    childDraftIds: Type.Optional(Type.Array(UuidSchema, { minItems: 1 })),
    placement: PublishPlacementSchema,
    recoveryConfirmation: Type.Optional(PublishRecoveryConfirmationSchema),
    saveBoardAsDefault: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type PublishTicketDraftRequest = Static<typeof PublishTicketDraftRequest>;

function childIdSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((id, index) => id === sortedB[index]);
}

/**
 * Ensures per-ticket placement lists exactly one choice for the route draft and every child
 * draft in the publish tree.
 */
export function publishPlacementCoversChildren(
  body: PublishTicketDraftRequest,
  routeDraftId: string,
  childDraftIds: readonly string[],
): boolean {
  if (body.childDraftIds !== undefined && !childIdSetsEqual(body.childDraftIds, childDraftIds)) {
    return false;
  }

  const { placement } = body;
  if (typeof placement === 'object' && placement !== null && 'mode' in placement) {
    if (placement.mode === 'per-ticket') {
      const choiceIds = Object.keys(placement.choices);
      if (choiceIds.length === 0) {
        return false;
      }
      return childIdSetsEqual(choiceIds, [routeDraftId, ...childDraftIds]);
    }
    return true;
  }

  return true;
}

export const TicketOperationStatus = Type.Object(
  {
    status: TicketOperationStatusValueSchema,
    needsRecoveryConfirmation: Type.Optional(Type.Boolean()),
    recoveryCandidate: Type.Optional(
      Type.Object(
        {
          issueKey: Type.String({ minLength: 1 }),
          operationId: UuidSchema,
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type TicketOperationStatus = Static<typeof TicketOperationStatus>;

export const PublishResultResponse = Type.Object(
  {
    draftId: UuidSchema,
    payloadHash: Sha256RefSchema,
    create: TicketOperationStatus,
    place: Type.Optional(TicketOperationStatus),
    issueKey: Type.Optional(Type.String({ minLength: 1 })),
    issueKeysByDraftId: Type.Optional(Type.Record(UuidSchema, Type.String({ minLength: 1 }))),
  },
  objectOptions,
);
export type PublishResultResponse = Static<typeof PublishResultResponse>;

export const UpdateTicketDescriptionRequest = Type.Object(
  {
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type UpdateTicketDescriptionRequest = Static<typeof UpdateTicketDescriptionRequest>;

export const DescriptionUpdateResponse = Type.Object(
  {
    draftId: UuidSchema,
    operation: TicketOperationStatus,
  },
  objectOptions,
);
export type DescriptionUpdateResponse = Static<typeof DescriptionUpdateResponse>;

export const ListTicketBoardsQuery = Type.Object(
  {
    container: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type ListTicketBoardsQuery = Static<typeof ListTicketBoardsQuery>;

export const TicketBoardListResponse = Type.Object(
  {
    items: Type.Array(TicketBoardSummarySchema),
  },
  objectOptions,
);
export type TicketBoardListResponse = Static<typeof TicketBoardListResponse>;

export const TicketBoardParams = Type.Object({ id: Type.String({ minLength: 1 }) }, objectOptions);
export type TicketBoardParams = Static<typeof TicketBoardParams>;

export const TicketIterationListResponse = Type.Object(
  {
    items: Type.Array(TicketIterationSchema),
  },
  objectOptions,
);
export type TicketIterationListResponse = Static<typeof TicketIterationListResponse>;

export const TicketLinkParams = Type.Object({ key: Type.String({ minLength: 1 }) }, objectOptions);
export type TicketLinkParams = Static<typeof TicketLinkParams>;

export const TicketDriftResponse = Type.Object(
  {
    issueKey: Type.String({ minLength: 1 }),
    specVersion: SemVerSchema,
    driftStatus: Type.String({ minLength: 1 }),
    changedSections: Type.Array(Type.String()),
    lastSyncedAt: Iso8601Schema,
  },
  objectOptions,
);
export type TicketDriftResponse = Static<typeof TicketDriftResponse>;

export const TICKETS_ROUTES = [
  {
    method: 'GET',
    path: '/flavours',
    response: FlavourListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ticket-drafts',
    body: CreateTicketDraftRequest,
    response: TicketDraftResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ticket-drafts',
    query: ListTicketDraftsQuery,
    response: TicketDraftListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ticket-drafts/{id}',
    params: TicketDraftParams,
    response: TicketDraftResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ticket-drafts/{id}/interview',
    params: TicketDraftParams,
    body: InterviewTicketDraftRequest,
    response: AgentEvent,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ticket-drafts/{id}/validate',
    params: TicketDraftParams,
    response: TicketValidationResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ticket-drafts/{id}/preview',
    params: TicketDraftParams,
    query: TicketDraftPreviewQuery,
    response: TicketPreviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ticket-drafts/{id}/publish',
    params: TicketDraftParams,
    body: PublishTicketDraftRequest,
    response: PublishResultResponse,
    approvalActions: ['ticket.issue.create', 'ticket.issue.update'],
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ticket-drafts/{id}/description-update',
    params: TicketDraftParams,
    body: UpdateTicketDescriptionRequest,
    response: DescriptionUpdateResponse,
    approvalAction: 'ticket.issue.update',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/tickets/boards',
    query: ListTicketBoardsQuery,
    response: TicketBoardListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/tickets/boards/{id}/iterations',
    params: TicketBoardParams,
    response: TicketIterationListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ticket-links/{key}/drift',
    params: TicketLinkParams,
    response: TicketDriftResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

/**
 * Validates publish bodies including per-ticket placement coverage for the route draft and the
 * given child ids.
 */
export function checkPublishTicketDraftRequest(
  value: unknown,
  routeDraftId: string,
  childDraftIds: readonly string[],
): value is PublishTicketDraftRequest {
  if (!Value.Check(PublishTicketDraftRequest, value)) {
    return false;
  }
  return publishPlacementCoversChildren(value, routeDraftId, childDraftIds);
}
