// SPDX-License-Identifier: Apache-2.0
// Mount prefixes for route tables. Table paths are unprefixed; the server mounts every module
// under the workspace-scoped prefix.

export const API_V2_WORKSPACE_PREFIX = '/api/v2/ws/:wsSlug' as const;
export const API_V2_SUPERVISOR_PREFIX = '/api/v2' as const;

export type MountPrefix = 'v2-workspace';

export type RunReadRoute = {
  readonly method: 'GET' | 'POST';
  readonly path: string;
};

/** Concrete workspace-scoped URL path for a table path. */
export function workspaceApiPath(slug: string, tablePath: string): string {
  return `/api/v2/ws/${slug}${tablePath}`;
}

/** Converts `{id}` template parameters to the router's `:id` form. */
export function toFastifyPath(tablePath: string): string {
  return tablePath.replace(/\{([^}]+)\}/g, ':$1');
}

/** The only routes a run-read credential may call, as unprefixed table paths. */
export const RUN_READ_ROUTES: readonly RunReadRoute[] = Object.freeze([
  { method: 'POST', path: '/mcp-calls' },
  { method: 'GET', path: '/toggles' },
]);
