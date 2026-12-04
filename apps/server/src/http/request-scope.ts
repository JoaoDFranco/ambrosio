// SPDX-License-Identifier: Apache-2.0
import type { FastifyRequest } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { WorkspacePoolHandle } from '@ambrosio/app-platform';

export type RequestCredential =
  { readonly scope: 'owner' } | { readonly scope: 'run-read'; readonly runId: string };

/** Per-request workspace and credential state set by the authentication hook. */
export type RequestScope = {
  readonly useCaseContext: UseCaseContext;
  readonly workspaceSlug: string;
  readonly credential: RequestCredential;
};

export type AuthKind = 'cookie' | 'bearer';

/** Mutable per-request fields set by the authentication hook and read by route handlers. */
export type RequestState = {
  /** Set for authenticated `/api/` requests; absent on public routes and static assets. */
  scope?: RequestScope;
  /** Leased pools of the workspace named by the route; absent on supervisor-level routes. */
  workspace?: WorkspacePoolHandle;
  authKind?: AuthKind;
  /** Workspace slug named by the route prefix, or the default slug on the legacy alias. */
  routeSlug?: string;
  useCaseContext?: UseCaseContext;
  requestId: string;
};

/** Typed access to the request fields declared in {@link RequestState}. */
export function requestState(request: FastifyRequest): RequestState {
  return request as FastifyRequest & RequestState;
}
