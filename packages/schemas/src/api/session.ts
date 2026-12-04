// SPDX-License-Identifier: Apache-2.0
// Session exchange, logout and health DTOs with the session route table.

import { Type, type Static, type TSchema } from '@sinclair/typebox';

import type { ApprovalAction } from '../approvals';
import { Iso8601Schema, ProblemDetailsSchema } from '../common';
import { ExchangeTokenSchema } from '../runtime/home-config';

const objectOptions = { additionalProperties: false as const };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type ApiRoute = {
  readonly method: HttpMethod;
  readonly path: string;
  readonly params?: TSchema;
  readonly query?: TSchema;
  readonly body?: TSchema;
  readonly bodyEncoding?: 'multipart/form-data';
  readonly response?: TSchema;
  readonly responseMediaType?: 'text/html';
  readonly sse?: true;
  readonly approvalAction?: ApprovalAction;
  readonly approvalActions?: readonly ApprovalAction[];
  readonly errors: typeof ProblemDetailsSchema;
};

export const CreateSessionRequest = Type.Object(
  {
    token: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CreateSessionRequest = Static<typeof CreateSessionRequest>;

export const SessionResponse = Type.Object(
  {
    actor: Type.String({ minLength: 1 }),
    expiresAt: Iso8601Schema,
  },
  objectOptions,
);
export type SessionResponse = Static<typeof SessionResponse>;

export const ExchangeTokenResponse = Type.Object(
  {
    exchangeToken: ExchangeTokenSchema,
    expiresAt: Iso8601Schema,
  },
  objectOptions,
);
export type ExchangeTokenResponse = Static<typeof ExchangeTokenResponse>;

const HEALTH_STATUSES = ['ok', 'degraded', 'down'] as const;
const HealthStatusSchema = Type.Union(HEALTH_STATUSES.map((value) => Type.Literal(value)));

const HealthCheckSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    status: HealthStatusSchema,
    detail: Type.Optional(Type.String()),
  },
  objectOptions,
);

export const HealthResponse = Type.Object(
  {
    status: HealthStatusSchema,
    schemaVersion: Type.String({ minLength: 1 }),
    checks: Type.Array(HealthCheckSchema),
  },
  objectOptions,
);
export type HealthResponse = Static<typeof HealthResponse>;

export const SESSION_ROUTES = [
  {
    method: 'POST',
    path: '/session',
    body: CreateSessionRequest,
    response: SessionResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/session',
    response: Type.Null(),
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/session/exchange-token',
    response: ExchangeTokenResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/health',
    response: HealthResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
