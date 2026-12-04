// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for workspace administration: local models, harnesses, routing and self-improvement. */

import type {
  HarnessDiscoveryResponse,
  ListLocalModelsQuery,
  LocalModelCatalogueResponse,
  ProbeLocalRuntimeRequest,
  ProbeLocalRuntimeResponse,
  PreviewRoutingRequest,
  RoutingPolicyResponse,
  RoutingPreviewResponse,
  SelfImprovementMatrix,
} from '@ambrosio/schemas';
import {
  HarnessDiscoveryResponse as HarnessDiscoveryResponseSchema,
  LocalModelCatalogueResponse as LocalModelCatalogueResponseSchema,
  ProbeLocalRuntimeResponse as ProbeLocalRuntimeResponseSchema,
  RoutingPreviewResponse as RoutingPreviewResponseSchema,
  RoutingPolicyResponse as RoutingPolicyResponseSchema,
  SelfImprovementMatrixSchema,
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

import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { unwrap, useApiClient } from './shared';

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

/** Lists the local model catalogue, optionally narrowed to one hardware tier. */
export function useLocalModels(
  params?: ListLocalModelsQuery,
): UseQueryResult<LocalModelCatalogueResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.admin.localModels(params?.hardwareTier),
    queryFn: async () => {
      const result = await client.get<LocalModelCatalogueResponse>('/models/local', {
        query: { ...params },
        schema: LocalModelCatalogueResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Probes one loopback runtime for reachability and hardware state. */
export function useProbeLocalRuntime(): UseMutationResult<
  ProbeLocalRuntimeResponse,
  ApiError,
  ProbeLocalRuntimeRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (variables) => {
      const result = await client.post<ProbeLocalRuntimeResponse>('/models/local/probe', {
        body: variables as unknown as Record<string, unknown>,
        schema: ProbeLocalRuntimeResponseSchema,
      });
      return unwrap(result);
    },
  });
}

/** Lists the harnesses found on this machine with their readiness. */
export function useHarnesses(): UseQueryResult<HarnessDiscoveryResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.admin.harnesses(),
    queryFn: async () => {
      const result = await client.get<HarnessDiscoveryResponse>('/harnesses', {
        schema: HarnessDiscoveryResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the model routing policy of the workspace. */
export function useRoutingPolicy(): UseQueryResult<RoutingPolicyResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.admin.routingPolicy(),
    queryFn: async () => {
      const result = await client.get<RoutingPolicyResponse>('/routing/policy', {
        schema: RoutingPolicyResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the self-improvement matrix. */
export function useSelfImprovementMatrix(): UseQueryResult<SelfImprovementMatrix, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.admin.selfImprovementMatrix(),
    queryFn: async () => {
      const result = await client.get<SelfImprovementMatrix>('/self-improvement/matrix', {
        schema: SelfImprovementMatrixSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Replaces the self-improvement matrix. */
export function usePutSelfImprovementMatrix(): UseMutationResult<
  SelfImprovementMatrix,
  ApiError,
  SelfImprovementMatrix
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (variables) => {
      const result = await client.put<SelfImprovementMatrix>('/self-improvement/matrix', {
        body: variables as unknown as Record<string, unknown>,
        schema: SelfImprovementMatrixSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.admin.selfImprovementMatrix() });
    },
  });
}

/** Previews which families author and critique a capability under the current routing policy. */
export function usePreviewRouting(): UseMutationResult<
  RoutingPreviewResponse,
  ApiError,
  PreviewRoutingRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (variables) => {
      const result = await client.post<RoutingPreviewResponse>('/routing/preview', {
        body: variables as unknown as Record<string, unknown>,
        schema: RoutingPreviewResponseSchema,
      });
      return unwrap(result);
    },
  });
}
