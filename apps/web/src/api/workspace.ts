// SPDX-License-Identifier: Apache-2.0
/** Active workspace tracking and one isolated query cache per workspace slug. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, createElement, useContext, useLayoutEffect, type ReactNode } from 'react';

import { isApiError } from './errors';

type ActiveWorkspaceGetter = () => string | undefined;
type ActiveWorkspaceListener = () => void;

let activeWorkspaceGetter: ActiveWorkspaceGetter = () => undefined;
const activeWorkspaceListeners = new Set<ActiveWorkspaceListener>();

/** Registers the function that supplies the active workspace slug, then notifies listeners. */
export function configureActiveWorkspace(get: ActiveWorkspaceGetter): void {
  const previous = activeWorkspaceGetter();
  activeWorkspaceGetter = get;
  if (previous !== get()) {
    for (const listener of [...activeWorkspaceListeners]) {
      listener();
    }
  }
}

/** Returns the slug of the active workspace, or undefined when none is active. */
export function getActiveWorkspaceSlug(): string | undefined {
  return activeWorkspaceGetter();
}

/** Calls `listener` whenever the active workspace changes; returns an unsubscribe function. */
export function onActiveWorkspaceChange(listener: ActiveWorkspaceListener): () => void {
  activeWorkspaceListeners.add(listener);
  return () => {
    activeWorkspaceListeners.delete(listener);
  };
}

const workspaceClients = new Map<string, QueryClient>();

function retryUnlessClientError(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

/** Returns the query client that belongs to a workspace, creating it on first use. */
export function queryClientFor(slug: string): QueryClient {
  const existing = workspaceClients.get(slug);
  if (existing !== undefined) {
    return existing;
  }
  const created = new QueryClient({
    defaultOptions: { queries: { retry: retryUnlessClientError } },
  });
  workspaceClients.set(slug, created);
  return created;
}

/** Clears and drops the query client of one workspace; other workspaces are untouched. */
export function forgetWorkspace(slug: string): void {
  const client = workspaceClients.get(slug);
  if (client === undefined) {
    return;
  }
  client.clear();
  workspaceClients.delete(slug);
}

const WorkspaceSlugContext = createContext<string | undefined>(undefined);

export type WorkspaceProviderProps = {
  readonly slug: string;
  readonly children?: ReactNode;
};

/** Makes `slug` the active workspace and renders its own query cache for the subtree. */
export function WorkspaceProvider({ slug, children }: WorkspaceProviderProps): ReactNode {
  useLayoutEffect(() => {
    configureActiveWorkspace(() => slug);
    return () => {
      configureActiveWorkspace((): string | undefined => undefined);
    };
  }, [slug]);
  return createElement(
    WorkspaceSlugContext.Provider,
    { value: slug },
    createElement(QueryClientProvider, { client: queryClientFor(slug) }, children),
  );
}

/** Binds hooks in a subtree to one workspace slug without choosing a cache or the active workspace. */
export function WorkspaceSlugProvider({ slug, children }: WorkspaceProviderProps): ReactNode {
  return createElement(WorkspaceSlugContext.Provider, { value: slug }, children);
}

/** Binds a subtree to another workspace's client and cache without changing the active workspace. */
export function WorkspaceScope({ slug, children }: WorkspaceProviderProps): ReactNode {
  return createElement(
    WorkspaceSlugContext.Provider,
    { value: slug },
    createElement(QueryClientProvider, { client: queryClientFor(slug) }, children),
  );
}

/** Returns the slug of the enclosing workspace provider. */
export function useWorkspaceSlug(): string {
  const slug = useContext(WorkspaceSlugContext);
  if (slug === undefined) {
    throw new Error('useWorkspaceSlug must be used inside a WorkspaceProvider');
  }
  return slug;
}
