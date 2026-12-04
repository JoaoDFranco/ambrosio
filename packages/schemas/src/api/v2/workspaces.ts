// SPDX-License-Identifier: Apache-2.0
// Supervisor-level workspace registry routes, mounted once under the API root.

import { Type, type Static } from '@sinclair/typebox';

import { ProblemDetailsSchema } from '../../common';
import { WorkspaceSlugSchema, WorkspaceStateSchema } from '../../v2/workspace-supervisor-schemas';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

export const WorkspaceSummaryResponse = Type.Object(
  {
    slug: WorkspaceSlugSchema,
    displayName: Type.String({ minLength: 1, maxLength: 80 }),
    isDefault: Type.Boolean(),
    state: WorkspaceStateSchema,
    repoCount: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type WorkspaceSummaryResponse = Static<typeof WorkspaceSummaryResponse>;

export const WorkspaceListResponse = Type.Object(
  { items: Type.Array(WorkspaceSummaryResponse) },
  objectOptions,
);
export type WorkspaceListResponse = Static<typeof WorkspaceListResponse>;

export const RegisterWorkspaceRequest = Type.Object({ slug: WorkspaceSlugSchema }, objectOptions);
export type RegisterWorkspaceRequest = Static<typeof RegisterWorkspaceRequest>;

export const WorkspaceSlugParams = Type.Object({ slug: WorkspaceSlugSchema }, objectOptions);
export type WorkspaceSlugParams = Static<typeof WorkspaceSlugParams>;

export const UpdateWorkspaceRequest = Type.Object(
  {
    displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    gitEmail: Type.Optional(Type.String({ minLength: 3, maxLength: 254 })),
  },
  { ...objectOptions, minProperties: 1 },
);
export type UpdateWorkspaceRequest = Static<typeof UpdateWorkspaceRequest>;

export const WORKSPACE_SUPERVISOR_ROUTES = [
  {
    method: 'GET',
    path: '/workspaces',
    response: WorkspaceListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/workspaces',
    body: RegisterWorkspaceRequest,
    response: WorkspaceSummaryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/workspaces/{slug}',
    params: WorkspaceSlugParams,
    response: WorkspaceSummaryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PATCH',
    path: '/workspaces/{slug}',
    params: WorkspaceSlugParams,
    body: UpdateWorkspaceRequest,
    response: WorkspaceSummaryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/workspaces/{slug}/hibernate',
    params: WorkspaceSlugParams,
    response: WorkspaceSummaryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/workspaces/{slug}/default',
    params: WorkspaceSlugParams,
    response: WorkspaceSummaryResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
