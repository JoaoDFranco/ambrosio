// SPDX-License-Identifier: Apache-2.0
// Provider-neutral ticket reads and writes: the active provider descriptor, canonical search and
// the operation endpoint. Vendor names never appear in these shapes.

import { Type, type Static } from '@sinclair/typebox';

import { CursorPage, ProblemDetailsSchema, UuidSchema } from '../../common';
import {
  CanonicalTicketQuerySchema,
  TicketCommentSchema,
  TicketDraftSchema,
  TicketIssueSchema,
  TicketOperationStatusValueSchema,
  TicketPatchSchema,
  TicketProviderDescriptorSchema,
  TicketTransitionSchema,
} from '../../v2/ticket-provider-schemas';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

export const TicketProviderQuery = Type.Object(
  { project: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type TicketProviderQuery = Static<typeof TicketProviderQuery>;

export const TicketProviderResponse = TicketProviderDescriptorSchema;
export type TicketProviderResponse = Static<typeof TicketProviderResponse>;

export const SearchTicketsQuery = CanonicalTicketQuerySchema;
export type SearchTicketsQuery = Static<typeof SearchTicketsQuery>;

export const TicketSearchResponse = CursorPage(TicketIssueSchema);
export type TicketSearchResponse = Static<typeof TicketSearchResponse>;

const approvalId = Type.Optional(UuidSchema);
const issueKey = Type.String({ minLength: 1 });

export const TicketOperationRequest = Type.Union([
  Type.Object(
    { op: Type.Literal('create'), payload: TicketDraftSchema, approvalId },
    objectOptions,
  ),
  Type.Object(
    {
      op: Type.Literal('update'),
      payload: Type.Object({ key: issueKey, patch: TicketPatchSchema }, objectOptions),
      approvalId,
    },
    objectOptions,
  ),
  Type.Object(
    {
      op: Type.Literal('transition'),
      payload: Type.Object({ key: issueKey, transition: TicketTransitionSchema }, objectOptions),
      approvalId,
    },
    objectOptions,
  ),
  Type.Object(
    {
      op: Type.Literal('comment'),
      payload: Type.Object({ key: issueKey, bodyMd: Type.String({ minLength: 1 }) }, objectOptions),
      approvalId,
    },
    objectOptions,
  ),
]);
export type TicketOperationRequest = Static<typeof TicketOperationRequest>;

export const TicketOperationResponse = Type.Object(
  {
    op: Type.Union([
      Type.Literal('create'),
      Type.Literal('update'),
      Type.Literal('transition'),
      Type.Literal('comment'),
    ]),
    status: TicketOperationStatusValueSchema,
    issue: Type.Union([TicketIssueSchema, Type.Null()]),
    comment: Type.Union([TicketCommentSchema, Type.Null()]),
  },
  objectOptions,
);
export type TicketOperationResponse = Static<typeof TicketOperationResponse>;

export const TICKETS_V2_ROUTES = [
  {
    method: 'GET',
    path: '/ticket-provider',
    query: TicketProviderQuery,
    response: TicketProviderResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/tickets',
    query: SearchTicketsQuery,
    response: TicketSearchResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/tickets/ops',
    body: TicketOperationRequest,
    response: TicketOperationResponse,
    approvalActions: [
      'ticket.issue.create',
      'ticket.issue.update',
      'ticket.issue.transition',
      'ticket.comment.create',
    ],
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
