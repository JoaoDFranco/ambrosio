// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for projects and the park-and-resume handoff packet. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  ContextResumePacketShape,
  ListProjectsQuery,
  ParaProjectShape,
  ProjectBrainsResponse,
  ProjectListResponse,
  PutProjectBrainsRequest,
  UpdateProjectRequest,
  WriteHandoffRequest,
} from '@ambrosio/schemas';
import {
  ContextResumePacketSchema,
  ParaProjectSchema,
  ProjectBrainsResponse as ProjectBrainsResponseSchema,
  ProjectListResponse as ProjectListResponseSchema,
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

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { assertDefined, unwrap, useApiClient } from './shared';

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

/** Lists the projects of the active workspace. */
export function useProjects(
  params?: ListProjectsQuery,
): UseQueryResult<ProjectListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.projects.list({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<ProjectListResponse>('/projects', {
        query: { ...params, limit },
        schema: ProjectListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the stored handoff packet of a project; it is always re-read and never calls a model. */
export function useHandoffPacket(
  projectSlug: string | undefined,
): UseQueryResult<ContextResumePacketShape, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      projectSlug === undefined
        ? [...queryKeys.projects.all, 'handoff', 'disabled']
        : queryKeys.projects.handoff(projectSlug),
    enabled: projectSlug !== undefined,
    staleTime: 0,
    queryFn: async () => {
      const result = await client.get<ContextResumePacketShape>(
        apiPath('/projects/{slug}/handoff', { slug: assertDefined(projectSlug, 'projectSlug') }),
        { schema: ContextResumePacketSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type ParkProjectVariables = {
  readonly projectSlug: string;
  readonly breadcrumb?: string;
};

/** Writes the handoff packet of a project with an optional one-line breadcrumb. */
export function useParkProject(): UseMutationResult<
  ContextResumePacketShape,
  ApiError,
  ParkProjectVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ projectSlug, breadcrumb }) => {
      const body: WriteHandoffRequest =
        breadcrumb === undefined || breadcrumb.length === 0 ? {} : { breadcrumbNote: breadcrumb };
      const result = await client.post<ContextResumePacketShape>(
        apiPath('/projects/{slug}/handoff', { slug: projectSlug }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ContextResumePacketSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { projectSlug }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.handoff(projectSlug) });
    },
  });
}

/** Reads the brain bindings, routing mode and compiled envelope of a project. */
export function useProjectBrains(
  projectSlug: string | undefined,
): UseQueryResult<ProjectBrainsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      projectSlug === undefined
        ? [...queryKeys.projects.all, 'brains', 'disabled']
        : queryKeys.projects.brains(projectSlug),
    enabled: projectSlug !== undefined,
    queryFn: async () => {
      const result = await client.get<ProjectBrainsResponse>(
        apiPath('/projects/{slug}/brains', { slug: assertDefined(projectSlug, 'projectSlug') }),
        { schema: ProjectBrainsResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type PutProjectBrainsVariables = {
  readonly projectSlug: string;
  readonly request: PutProjectBrainsRequest;
};

/** Replaces the routing mode and bindings of a project; the service recompiles the envelope. */
export function usePutProjectBrains(): UseMutationResult<
  ProjectBrainsResponse,
  ApiError,
  PutProjectBrainsVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ projectSlug, request }) => {
      const result = await client.put<ProjectBrainsResponse>(
        apiPath('/projects/{slug}/brains', { slug: projectSlug }),
        {
          body: request as unknown as Record<string, unknown>,
          schema: ProjectBrainsResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { projectSlug }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.brains(projectSlug) });
    },
  });
}

export type UpdateProjectVariables = {
  readonly projectSlug: string;
  readonly request: UpdateProjectRequest;
};

/** Updates the title, ticket provider or repository bindings of a project; the service resolves real paths. */
export function useUpdateProject(): UseMutationResult<
  ParaProjectShape,
  ApiError,
  UpdateProjectVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ projectSlug, request }) => {
      const result = await client.patch<ParaProjectShape>(
        apiPath('/projects/{slug}', { slug: projectSlug }),
        {
          body: request as unknown as Record<string, unknown>,
          schema: ParaProjectSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
    },
  });
}
