// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the blueprints API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  AgentListResponse,
  AgentExportResponse,
  AgentImportResponse,
  AgentProposalResponse,
  AgentResponse,
  BlueprintListResponse,
  CatalogueListResponse,
  CatalogueResponse,
  CatalogueSyncResponse,
  CompiledArtifactResponse,
  CompileBlueprintQuery,
  CreateCatalogueRequest,
  CreateKnowledgeReferenceRequest,
  DecideReferenceRequest,
  EffectiveBlueprintQuery,
  EffectiveBlueprintResponse,
  EvalRunResponse,
  ExportAgentRequest,
  ImportAgentRequest,
  KnowledgeReference,
  KnowledgeReferenceListResponse,
  PackageBagDecisionRequest,
  PinAgentRequest,
  ProposeAgentRequest,
  ReferenceHistoryResponse,
  RunBlueprintEvalsRequest,
  TrustAgentRequest,
} from '@ambrosio/schemas';
import {
  AgentListResponse as AgentListResponseSchema,
  AgentExportResponse as AgentExportResponseSchema,
  AgentImportResponse as AgentImportResponseSchema,
  AgentProposalResponse as AgentProposalResponseSchema,
  AgentResponse as AgentResponseSchema,
  BlueprintListResponse as BlueprintListResponseSchema,
  CatalogueListResponse as CatalogueListResponseSchema,
  CatalogueResponse as CatalogueResponseSchema,
  CatalogueSyncResponse as CatalogueSyncResponseSchema,
  CompiledArtifactResponse as CompiledArtifactResponseSchema,
  EffectiveBlueprintResponse as EffectiveBlueprintResponseSchema,
  EvalRunResponse as EvalRunResponseSchema,
  KnowledgeReference as KnowledgeReferenceSchema,
  KnowledgeReferenceListResponse as KnowledgeReferenceListResponseSchema,
  ReferenceHistoryResponse as ReferenceHistoryResponseSchema,
} from '@ambrosio/schemas';
import type { PageQuery } from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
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

const MUTATION_RETRY = false as const;

const useApiQuery = useQuery as <TData>(
  options: UseQueryOptions<TData, ApiError>,
) => UseQueryResult<TData, ApiError>;

const useApiInfiniteQuery = useInfiniteQuery as <TData>(
  options: Parameters<typeof useInfiniteQuery<TData, ApiError>>[0],
) => UseInfiniteQueryResult<InfiniteData<TData>, ApiError>;

const useApiMutation = useMutation as <TData, TVariables = void>(
  options: UseMutationOptions<TData, ApiError, TVariables>,
) => UseMutationResult<TData, ApiError, TVariables>;

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

async function invalidateAgent(
  queryClient: ReturnType<typeof useQueryClient>,
  key: string,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agents() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agent(key) }),
  ]);
}

export function useBlueprints(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<BlueprintListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.blueprints.list({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<BlueprintListResponse>('/blueprints', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: BlueprintListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useEffectiveBlueprint(
  key: string | undefined,
  params?: EffectiveBlueprintQuery,
): UseQueryResult<EffectiveBlueprintResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined
        ? ['blueprints', 'effective', 'disabled']
        : queryKeys.blueprints.effective(key, params),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<EffectiveBlueprintResponse>(
        apiPath('/blueprints/{key}/effective', { key: assertDefined(key, 'key') }),
        { query: params, schema: EffectiveBlueprintResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type CompileBlueprintVariables = { readonly key: string } & CompileBlueprintQuery;

export function useCompileBlueprint(): UseMutationResult<
  CompiledArtifactResponse,
  ApiError,
  CompileBlueprintVariables
> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, target }) => {
      const result = await client.post<CompiledArtifactResponse>(
        apiPath('/blueprints/{key}/compile', { key }),
        { query: { target }, schema: CompiledArtifactResponseSchema },
      );
      return unwrap(result);
    },
  });
}

export type RunBlueprintEvalsVariables = { readonly key: string } & RunBlueprintEvalsRequest;

export function useRunBlueprintEvals(): UseMutationResult<
  EvalRunResponse,
  ApiError,
  RunBlueprintEvalsVariables
> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.post<EvalRunResponse>(
        apiPath('/blueprints/{key}/evals/run', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: EvalRunResponseSchema,
        },
      );
      return unwrap(result);
    },
  });
}

export function useAgents(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<AgentListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.blueprints.agents({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<AgentListResponse>('/agents', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: AgentListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useAgent(key: string | undefined): UseQueryResult<AgentResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined ? ['blueprints', 'agent', 'disabled'] : queryKeys.blueprints.agent(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<AgentResponse>(
        apiPath('/agents/{key}', { key: assertDefined(key, 'key') }),
        {
          schema: AgentResponseSchema,
        },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useImportAgent(): UseMutationResult<
  AgentImportResponse,
  ApiError,
  ImportAgentRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<AgentImportResponse>('/agents/import', {
        body: variables as unknown as Record<string, unknown>,
        schema: AgentImportResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agents() });
    },
  });
}

export type ExportAgentVariables = { readonly key: string } & ExportAgentRequest;

export function useExportAgent(): UseMutationResult<
  AgentExportResponse,
  ApiError,
  ExportAgentVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.post<AgentExportResponse>(
        apiPath('/agents/{key}/export', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: AgentExportResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await invalidateAgent(queryClient, key);
    },
  });
}

export type TrustAgentVariables = {
  readonly key: string;
  readonly approvalId: string;
} & TrustAgentRequest;

export function useTrustAgent(): UseMutationResult<AgentResponse, ApiError, TrustAgentVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, approvalId, ...body }) => {
      const result = await client.post<AgentResponse>(apiPath('/agents/{key}/trust', { key }), {
        body: body as unknown as Record<string, unknown>,
        approvalId,
        schema: AgentResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await invalidateAgent(queryClient, key);
    },
  });
}

export type PinAgentVariables = { readonly key: string } & PinAgentRequest;

export function usePinAgent(): UseMutationResult<AgentResponse, ApiError, PinAgentVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.post<AgentResponse>(apiPath('/agents/{key}/pin', { key }), {
        body: body as unknown as Record<string, unknown>,
        schema: AgentResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await invalidateAgent(queryClient, key);
    },
  });
}

export type ProposeAgentVariables = {
  readonly key: string;
  readonly approvalId: string;
} & ProposeAgentRequest;

export function useProposeAgent(): UseMutationResult<
  AgentProposalResponse,
  ApiError,
  ProposeAgentVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, approvalId, ...body }) => {
      const result = await client.post<AgentProposalResponse>(
        apiPath('/agents/{key}/propose', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId,
          schema: AgentProposalResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await invalidateAgent(queryClient, key);
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.catalogues() });
    },
  });
}

export function useCatalogues(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<CatalogueListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.blueprints.catalogues({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<CatalogueListResponse>('/catalogues', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: CatalogueListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useCreateCatalogue(): UseMutationResult<
  CatalogueResponse,
  ApiError,
  CreateCatalogueRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<CatalogueResponse>('/catalogues', {
        body: variables as unknown as Record<string, unknown>,
        schema: CatalogueResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.catalogues() });
    },
  });
}

export function useSyncCatalogue(): UseMutationResult<
  CatalogueSyncResponse,
  ApiError,
  { readonly id: string }
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id }) => {
      const result = await client.post<CatalogueSyncResponse>(
        apiPath('/catalogues/{id}/sync', { id }),
        { schema: CatalogueSyncResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.catalogues() });
    },
  });
}

export type AgentBagParams = { readonly layer?: string; readonly status?: string };

export function useAgentBag(
  key: string | undefined,
  params?: AgentBagParams & PageQuery,
): UseInfiniteQueryResult<InfiniteData<KnowledgeReferenceListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey:
      key === undefined
        ? ['blueprints', 'agentBag', 'disabled']
        : queryKeys.blueprints.agentBag(key, params),
    enabled: key !== undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<KnowledgeReferenceListResponse>(
        apiPath('/agents/{key}/bag', { key: assertDefined(key, 'key') }),
        {
          query: {
            ...params,
            limit,
            cursor: pageParam as string | undefined,
          },
          schema: KnowledgeReferenceListResponseSchema,
        },
      );
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export type CreateKnowledgeReferenceVariables = {
  readonly key: string;
} & CreateKnowledgeReferenceRequest;

export function useCreateKnowledgeReference(): UseMutationResult<
  KnowledgeReference,
  ApiError,
  CreateKnowledgeReferenceVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.post<KnowledgeReference>(
        apiPath('/agents/{key}/bag/references', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: KnowledgeReferenceSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agentBag(key) });
    },
  });
}

export type DecideReferenceVariables = {
  readonly id: string;
  readonly agentKey: string;
} & DecideReferenceRequest;

export function useDecideReference(): UseMutationResult<
  KnowledgeReference,
  ApiError,
  DecideReferenceVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, agentKey, ...body }) => {
      void agentKey;
      const result = await client.post<KnowledgeReference>(
        apiPath('/references/{id}/decision', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: KnowledgeReferenceSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id, agentKey }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.referenceHistory(id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agentBag(agentKey) }),
      ]);
    },
  });
}

export function useReferenceHistory(
  id: string | undefined,
): UseQueryResult<ReferenceHistoryResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['blueprints', 'referenceHistory', 'disabled']
        : queryKeys.blueprints.referenceHistory(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ReferenceHistoryResponse>(
        apiPath('/references/{id}/history', { id: assertDefined(id, 'id') }),
        { schema: ReferenceHistoryResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type PackageBagDecisionVariables = { readonly key: string } & PackageBagDecisionRequest;

/** Records a keep, hide or retire decision on one bag row; only bag rows change, never the package version. */
export function usePackageBagDecision(): UseMutationResult<
  KnowledgeReference,
  ApiError,
  PackageBagDecisionVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.post<KnowledgeReference>(
        apiPath('/packages/{key}/bag-decisions', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId: body.approvalId,
          schema: KnowledgeReferenceSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agentBag(key) });
    },
  });
}
