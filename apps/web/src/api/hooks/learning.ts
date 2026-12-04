// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the learning API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  DecideRetrospectiveRequest,
  DigestListResponse,
  DreamRunListResponse,
  DreamRunResponse,
  CardReviewResponse,
  DueLearningCardsResponse,
  LearningTopicListResponse,
  ListDigestsQuery,
  MetricsResponse,
  RetrospectiveListResponse,
  ReviewLearningCardRequest,
  StartDreamRunRequest,
  StudyItemListResponse,
} from '@ambrosio/schemas';
import {
  DigestListResponse as DigestListResponseSchema,
  DreamRunListResponse as DreamRunListResponseSchema,
  DreamRunResponse as DreamRunResponseSchema,
  DueLearningCardsResponse as DueLearningCardsResponseSchema,
  LearningTopicListResponse as LearningTopicListResponseSchema,
  MetricsResponse as MetricsResponseSchema,
  RetrospectiveListResponse as RetrospectiveListResponseSchema,
  StudyItemListResponse as StudyItemListResponseSchema,
  CardReviewResponse as CardReviewResponseSchema,
  validate,
} from '@ambrosio/schemas';
import type { PageQuery } from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  type InfiniteData,
  useMutation,
  useQuery,
  useQueryClient,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { unwrap, useApiClient } from './shared';

const MUTATION_RETRY = false as const;

const useApiQuery = useQuery as <TData>(
  options: UseQueryOptions<TData, ApiError>,
) => UseQueryResult<TData, ApiError>;

const useApiInfiniteQuery = useInfiniteQuery as <TData>(
  options: Parameters<typeof useInfiniteQuery<TData, ApiError>>[0],
) => UseInfiniteQueryResult<InfiniteData<TData>, ApiError>;

const useApiMutation = useMutation as <TData, TVariables = void>(
  options: Parameters<typeof useMutation<TData, ApiError, TVariables>>[0],
) => UseMutationResult<TData, ApiError, TVariables>;

type RetrospectiveSummary = RetrospectiveListResponse['items'][number];

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

function validateRetrospectiveSummary(value: unknown): RetrospectiveSummary {
  const validated = validate(RetrospectiveListResponseSchema, {
    items: [value],
    nextCursor: null,
  });
  if (!validated.ok) {
    const thrown = new Error(validated.error.message);
    throw Object.assign(thrown, {
      status: 0,
      code: 'schema_mismatch' as const,
      title: 'Response schema mismatch',
      detail: validated.error.message,
    });
  }
  const item = validated.value.items[0];
  if (item === undefined) {
    throw new Error('Retrospective summary missing from validated response');
  }
  return item;
}

function validateCardReview(value: unknown): CardReviewResponse {
  const validated = validate(CardReviewResponseSchema, value);
  if (!validated.ok) {
    const thrown = new Error(validated.error.message);
    throw Object.assign(thrown, {
      status: 0,
      code: 'schema_mismatch' as const,
      title: 'Response schema mismatch',
      detail: validated.error.message,
    });
  }
  return validated.value;
}

export function useRetrospectives(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<RetrospectiveListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.learning.retrospectives({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<RetrospectiveListResponse>('/retrospectives', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: RetrospectiveListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export type DecideRetrospectiveVariables = {
  readonly id: string;
} & DecideRetrospectiveRequest;

export function useDecideRetrospective(): UseMutationResult<
  RetrospectiveSummary,
  ApiError,
  DecideRetrospectiveVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<RetrospectiveSummary>(
        apiPath('/retrospectives/{id}/decision', { id }),
        {
          body: body as unknown as Record<string, unknown>,
        },
      );
      return validateRetrospectiveSummary(unwrap(result));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.learning.retrospectives() });
    },
  });
}

export function useStudyItems(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<StudyItemListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.learning.studyItems({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<StudyItemListResponse>('/study-items', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: StudyItemListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useLearningTopics(): UseQueryResult<LearningTopicListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.learning.topics(),
    queryFn: async () => {
      const result = await client.get<LearningTopicListResponse>('/learning-topics', {
        schema: LearningTopicListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useDigests(
  kind: 'overnight' | 'daily' | 'weekly',
  params?: Omit<ListDigestsQuery, 'kind'>,
): UseInfiniteQueryResult<InfiniteData<DigestListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.learning.digests(kind, { ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<DigestListResponse>('/digests', {
        query: { ...params, kind, limit, cursor: pageParam as string | undefined },
        schema: DigestListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useDueLearningCards(): UseQueryResult<DueLearningCardsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.learning.dueCards(),
    queryFn: async () => {
      const result = await client.get<DueLearningCardsResponse>('/learning-cards/due', {
        schema: DueLearningCardsResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type ReviewLearningCardVariables = { readonly id: string } & ReviewLearningCardRequest;

export function useReviewLearningCard(): UseMutationResult<
  CardReviewResponse,
  ApiError,
  ReviewLearningCardVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<CardReviewResponse>(
        apiPath('/learning-cards/{id}/review', { id }),
        {
          body: body as unknown as Record<string, unknown>,
        },
      );
      return validateCardReview(unwrap(result));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.learning.dueCards() });
    },
  });
}

export function useDreamRuns(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<DreamRunListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.learning.dreamRuns({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<DreamRunListResponse>('/dream-runs', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: DreamRunListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useStartDreamRun(): UseMutationResult<
  DreamRunResponse,
  ApiError,
  StartDreamRunRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<DreamRunResponse>('/dream-runs', {
        body: variables as unknown as Record<string, unknown>,
        schema: DreamRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.learning.dreamRuns() });
    },
  });
}

/** Aggregate learning metrics only; no per-person grouping. */
export function useMetrics(): UseQueryResult<MetricsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.learning.metrics(),
    queryFn: async () => {
      const result = await client.get<MetricsResponse>('/metrics', {
        schema: MetricsResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}
