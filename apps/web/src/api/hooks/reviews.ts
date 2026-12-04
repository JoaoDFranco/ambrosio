// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the reviews API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  AddReviewNoteRequest,
  CreateExternalReviewRequest,
  CreatePrDependencyRequest,
  CreateReviewInstructionRequest,
  DraftExternalReviewCommentsRequest,
  ExternalReviewListResponse,
  ExternalReviewResponse,
  FindingListResponse,
  FindingVerdictRequest,
  FollowUpListResponse,
  ListExternalReviewsQuery,
  ListPrsQuery,
  PostExternalReviewRequest,
  PostOwnReviewRequest,
  PostReviewReplyRequest,
  PrGraphResponse,
  PrListResponse,
  PrResponse,
  ReviewDraftsResponse,
  ReviewResponse,
  StartReviewRequest,
  TriageExternalReviewRequest,
} from '@ambrosio/schemas';
import type { ReviewFinding } from '@ambrosio/schemas';
import type { PrDependency } from '@ambrosio/schemas';
import {
  ExternalReviewListResponse as ExternalReviewListResponseSchema,
  ExternalReviewResponse as ExternalReviewResponseSchema,
  FindingListResponse as FindingListResponseSchema,
  FollowUpListResponse as FollowUpListResponseSchema,
  PrDependency as PrDependencySchema,
  PrGraphResponse as PrGraphResponseSchema,
  PrListResponse as PrListResponseSchema,
  PrResponse as PrResponseSchema,
  ReviewDraftsResponse as ReviewDraftsResponseSchema,
  ReviewFinding as ReviewFindingSchema,
  ReviewResponse as ReviewResponseSchema,
} from '@ambrosio/schemas';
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
import { assertDefined, unwrap, useApiClient } from './shared';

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

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

function isStaleHead(error: ApiError): boolean {
  return error.code === 'stale';
}

export function usePrs(
  params?: ListPrsQuery,
): UseInfiniteQueryResult<InfiniteData<PrListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.reviews.prs({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<PrListResponse>('/prs', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: PrListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function usePr(id: number | undefined): UseQueryResult<PrResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['reviews', 'pr', 'disabled'] : queryKeys.reviews.pr(String(id)),
    enabled: id !== undefined,
    queryFn: async () => {
      const prId = String(assertDefined(id, 'id'));
      const result = await client.get<PrResponse>(apiPath('/prs/{id}', { id: prId }), {
        schema: PrResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function usePrGraph(): UseQueryResult<PrGraphResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.reviews.prGraph(),
    queryFn: async () => {
      const result = await client.get<PrGraphResponse>('/pr-graph', {
        schema: PrGraphResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useCreatePrDependency(): UseMutationResult<
  PrDependency,
  ApiError,
  CreatePrDependencyRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<PrDependency>('/pr-dependencies', {
        body: variables as unknown as Record<string, unknown>,
        schema: PrDependencySchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.prGraph() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.prDependencies() }),
      ]);
    },
  });
}

export type DeletePrDependencyVariables = { readonly id: number };

export function useDeletePrDependency(): UseMutationResult<
  void,
  ApiError,
  DeletePrDependencyVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id }) => {
      const result = await client.delete<void>(
        apiPath('/pr-dependencies/{id}', { id: String(id) }),
      );
      unwrap(result);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.prGraph() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.prDependencies() }),
      ]);
    },
  });
}

export type StartReviewVariables = { readonly prId: number } & StartReviewRequest;

export function useStartReview(): UseMutationResult<
  ReviewResponse,
  ApiError,
  StartReviewVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ prId, ...body }) => {
      const result = await client.post<ReviewResponse>(
        apiPath('/prs/{id}/reviews', { id: String(prId) }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.review(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.pr(String(data.prId)) }),
      ]);
    },
  });
}

export function useReview(id: string | undefined): UseQueryResult<ReviewResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['reviews', 'review', 'disabled'] : queryKeys.reviews.review(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ReviewResponse>(
        apiPath('/reviews/{id}', { id: assertDefined(id, 'id') }),
        { schema: ReviewResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useFindings(
  reviewId: string | undefined,
): UseQueryResult<FindingListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      reviewId === undefined
        ? ['reviews', 'reviewFindings', 'disabled']
        : queryKeys.reviews.reviewFindings(reviewId),
    enabled: reviewId !== undefined,
    queryFn: async () => {
      const result = await client.get<FindingListResponse>(
        apiPath('/reviews/{id}/findings', { id: assertDefined(reviewId, 'reviewId') }),
        { schema: FindingListResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type FindingVerdictVariables = {
  readonly id: string;
  readonly reviewId: string;
} & FindingVerdictRequest;

export function useFindingVerdict(): UseMutationResult<
  ReviewFinding,
  ApiError,
  FindingVerdictVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, verdict, reason, headSha }) => {
      const body: FindingVerdictRequest = { verdict, reason, headSha };
      const result = await client.post<ReviewFinding>(apiPath('/findings/{id}/verdict', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: ReviewFindingSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (_data, { reviewId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.reviewFindings(reviewId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.review(reviewId) }),
      ]);
    },
  });
}

export type CreateReviewInstructionVariables = {
  readonly reviewId: string;
} & CreateReviewInstructionRequest;

export function useCreateReviewInstruction(): UseMutationResult<
  ReviewResponse,
  ApiError,
  CreateReviewInstructionVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ reviewId, ...body }) => {
      const result = await client.post<ReviewResponse>(
        apiPath('/reviews/{id}/instructions', { id: reviewId }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.review(data.id) });
    },
  });
}

export type PostOwnReviewVariables = { readonly reviewId: string } & PostOwnReviewRequest;

export function usePostOwnReview(): UseMutationResult<
  ReviewResponse,
  ApiError,
  PostOwnReviewVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ reviewId, headSha, findingIds, approvalId }) => {
      const result = await client.post<ReviewResponse>(
        apiPath('/reviews/{id}/post', { id: reviewId }),
        {
          body: { headSha, findingIds } as unknown as Record<string, unknown>,
          approvalId,
          schema: ReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.review(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.reviewFindings(data.id) }),
      ]);
    },
    onError: (error, variables) => {
      if (isApiError(error) && isStaleHead(error)) {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.reviews.review(variables.reviewId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.reviews.reviewFindings(variables.reviewId),
          }),
        ]);
      }
    },
  });
}

export function useCreateExternalReview(): UseMutationResult<
  ExternalReviewResponse,
  ApiError,
  CreateExternalReviewRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ExternalReviewResponse>('/external-reviews', {
        body: variables as unknown as Record<string, unknown>,
        schema: ExternalReviewResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReviews() });
    },
  });
}

export function useExternalReviews(
  params?: ListExternalReviewsQuery,
): UseInfiniteQueryResult<InfiniteData<ExternalReviewListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.reviews.externalReviews({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<ExternalReviewListResponse>('/external-reviews', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: ExternalReviewListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useExternalReview(
  id: string | undefined,
): UseQueryResult<ExternalReviewResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['reviews', 'externalReview', 'disabled']
        : queryKeys.reviews.externalReview(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ExternalReviewResponse>(
        apiPath('/external-reviews/{id}', { id: assertDefined(id, 'id') }),
        { schema: ExternalReviewResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type TriageExternalReviewVariables = {
  readonly id: string;
} & TriageExternalReviewRequest;

export function useTriageExternalReview(): UseMutationResult<
  ExternalReviewResponse,
  ApiError,
  TriageExternalReviewVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<ExternalReviewResponse>(
        apiPath('/external-reviews/{id}/triage', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ExternalReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReview(data.id) });
    },
  });
}

export type AddReviewNoteVariables = { readonly id: string } & AddReviewNoteRequest;

export function useAddReviewNote(): UseMutationResult<
  ExternalReviewResponse,
  ApiError,
  AddReviewNoteVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<ExternalReviewResponse>(
        apiPath('/external-reviews/{id}/notes', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ExternalReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReview(data.id) });
    },
  });
}

export type DraftExternalReviewCommentsVariables = {
  readonly id: string;
} & DraftExternalReviewCommentsRequest;

export function useDraftExternalReviewComments(): UseMutationResult<
  ReviewDraftsResponse,
  ApiError,
  DraftExternalReviewCommentsVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<ReviewDraftsResponse>(
        apiPath('/external-reviews/{id}/drafts', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ReviewDraftsResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReview(id) });
    },
  });
}

export type PostExternalReviewVariables = { readonly id: string } & PostExternalReviewRequest;

export function usePostExternalReview(): UseMutationResult<
  ExternalReviewResponse,
  ApiError,
  PostExternalReviewVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, headSha, payloadHash, approvalId }) => {
      const result = await client.post<ExternalReviewResponse>(
        apiPath('/external-reviews/{id}/post', { id }),
        {
          body: { headSha, payloadHash } as unknown as Record<string, unknown>,
          approvalId,
          schema: ExternalReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReview(data.id) });
    },
    onError: (error, variables) => {
      if (isApiError(error) && isStaleHead(error)) {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.reviews.externalReview(variables.id),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.reviews.externalReviewDrafts(variables.id),
          }),
        ]);
      }
    },
  });
}

export function useExternalReviewFollowUps(
  id: string | undefined,
): UseQueryResult<FollowUpListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['reviews', 'externalReviewFollowUps', 'disabled']
        : queryKeys.reviews.externalReviewFollowUps(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<FollowUpListResponse>(
        apiPath('/external-reviews/{id}/follow-ups', { id: assertDefined(id, 'id') }),
        { schema: FollowUpListResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type PostExternalReviewReplyVariables = {
  readonly id: string;
  readonly draftId: string;
} & PostReviewReplyRequest;

export function usePostExternalReviewReply(): UseMutationResult<
  ExternalReviewResponse,
  ApiError,
  PostExternalReviewReplyVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, draftId, headSha, payloadHash, approvalId }) => {
      const result = await client.post<ExternalReviewResponse>(
        apiPath('/external-reviews/{id}/replies/{draftId}/post', { id, draftId }),
        {
          body: { headSha, payloadHash } as unknown as Record<string, unknown>,
          approvalId,
          schema: ExternalReviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews.externalReview(data.id) }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.reviews.externalReviewFollowUps(data.id),
        }),
      ]);
    },
  });
}
