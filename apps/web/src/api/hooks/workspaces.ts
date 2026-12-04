// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the workspace registry, served by the supervisor client. */

import type { WorkspaceListResponse, WorkspaceSummaryResponse } from '@ambrosio/schemas';
import {
  WorkspaceListResponse as WorkspaceListResponseSchema,
  WorkspaceSummaryResponse as WorkspaceSummaryResponseSchema,
} from '@ambrosio/schemas';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';

import { apiPath, createSupervisorClient } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { assertDefined, unwrap } from './shared';

const useApiQuery = useQuery as <TData>(
  options: UseQueryOptions<TData, ApiError>,
) => UseQueryResult<TData, ApiError>;

const useApiMutation = useMutation as <TData, TVariables = void>(
  options: UseMutationOptions<TData, ApiError, TVariables>,
) => UseMutationResult<TData, ApiError, TVariables>;

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

/** Lists every workspace the supervisor knows about. */
export function useWorkspaces(): UseQueryResult<WorkspaceListResponse, ApiError> {
  return useApiQuery({
    queryKey: queryKeys.workspaces.list(),
    queryFn: async () => {
      const result = await createSupervisorClient().get<WorkspaceListResponse>('/workspaces', {
        schema: WorkspaceListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads one workspace summary. */
export function useWorkspace(
  slug: string | undefined,
): UseQueryResult<WorkspaceSummaryResponse, ApiError> {
  return useApiQuery({
    queryKey:
      slug === undefined
        ? [...queryKeys.workspaces.all, 'detail', 'disabled']
        : queryKeys.workspaces.detail(slug),
    enabled: slug !== undefined,
    queryFn: async () => {
      const result = await createSupervisorClient().get<WorkspaceSummaryResponse>(
        apiPath('/workspaces/{slug}', { slug: assertDefined(slug, 'slug') }),
        { schema: WorkspaceSummaryResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Makes a workspace the default one the CLI and bookmarks open. */
export function useSetDefaultWorkspace(): UseMutationResult<
  WorkspaceSummaryResponse,
  ApiError,
  { readonly slug: string }
> {
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ slug }) => {
      const result = await createSupervisorClient().post<WorkspaceSummaryResponse>(
        apiPath('/workspaces/{slug}/default', { slug }),
        { schema: WorkspaceSummaryResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all });
    },
  });
}

/** Releases the resources of an idle workspace; it wakes on its next request. */
export function useHibernateWorkspace(): UseMutationResult<
  WorkspaceSummaryResponse,
  ApiError,
  { readonly slug: string }
> {
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ slug }) => {
      const result = await createSupervisorClient().post<WorkspaceSummaryResponse>(
        apiPath('/workspaces/{slug}/hibernate', { slug }),
        { schema: WorkspaceSummaryResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all });
    },
  });
}
