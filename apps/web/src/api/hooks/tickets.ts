// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the tickets API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  CreateTicketDraftRequest,
  DescriptionUpdateResponse,
  FlavourListResponse,
  InterviewTicketDraftRequest,
  ListTicketBoardsQuery,
  TicketBoardListResponse,
  TicketIterationListResponse,
  ListTicketDraftsQuery,
  PublishResultResponse,
  TicketDraftPreviewQuery,
  PublishTicketDraftRequest,
  TicketDraftListResponse,
  TicketDraftResponse,
  TicketDriftResponse,
  TicketPreviewResponse,
  TicketProviderResponse,
  TicketValidationResponse,
  UpdateTicketDescriptionRequest,
} from '@ambrosio/schemas';
import type { AgentEvent } from '@ambrosio/schemas';
import {
  DescriptionUpdateResponse as DescriptionUpdateResponseSchema,
  FlavourListResponse as FlavourListResponseSchema,
  TicketBoardListResponse as TicketBoardListResponseSchema,
  TicketIterationListResponse as TicketIterationListResponseSchema,
  PublishResultResponse as PublishResultResponseSchema,
  TicketDraftListResponse as TicketDraftListResponseSchema,
  TicketDraftResponse as TicketDraftResponseSchema,
  TicketDriftResponse as TicketDriftResponseSchema,
  TicketPreviewResponse as TicketPreviewResponseSchema,
  TicketProviderDescriptorSchema,
  TicketValidationResponse as TicketValidationResponseSchema,
} from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { subscribeSse, type SseEvent } from '../sse';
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

export type SseHookStatus = 'connecting' | 'open' | 'closed' | 'error';

export type SseHookState<T> = {
  readonly events: readonly T[];
  readonly status: SseHookStatus;
  readonly lastEventId: string | undefined;
};

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

function useSsePostStream<T>(
  path: string | undefined,
  body: Readonly<Record<string, unknown>> | undefined,
  onEventData: (data: T) => void,
): SseHookState<T> {
  const [events, setEvents] = useState<readonly T[]>([]);
  const [status, setStatus] = useState<SseHookStatus>('connecting');
  const [lastEventId, setLastEventId] = useState<string | undefined>();

  const appendEvent = useCallback(
    (data: T) => {
      setEvents((prev) => [...prev, data]);
      onEventData(data);
    },
    [onEventData],
  );

  const bodyKey = body === undefined ? undefined : JSON.stringify(body);

  useEffect(() => {
    if (path === undefined) {
      setStatus('closed');
      return;
    }
    setEvents([]);
    setStatus('connecting');
    const requestBody: unknown = bodyKey === undefined ? undefined : JSON.parse(bodyKey);
    const subscription = subscribeSse<T>({
      path,
      method: 'POST',
      body: requestBody as Readonly<Record<string, unknown>> | undefined,
      onEvent: (event: SseEvent<T>) => {
        setStatus('open');
        if (event.id !== undefined) {
          setLastEventId(event.id);
        }
        appendEvent(event.data);
      },
      onError: () => {
        setStatus('error');
      },
    });
    return () => {
      subscription.close();
      setStatus('closed');
    };
  }, [path, bodyKey, appendEvent]);

  return { events, status, lastEventId };
}

export function useFlavours(): UseQueryResult<FlavourListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.tickets.flavours(),
    queryFn: async () => {
      const result = await client.get<FlavourListResponse>('/flavours', {
        schema: FlavourListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useCreateTicketDraft(): UseMutationResult<
  TicketDraftResponse,
  ApiError,
  CreateTicketDraftRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<TicketDraftResponse>('/ticket-drafts', {
        body: variables as unknown as Record<string, unknown>,
        schema: TicketDraftResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.tickets.drafts() });
    },
  });
}

export function useTicketDrafts(
  params?: ListTicketDraftsQuery,
): UseInfiniteQueryResult<InfiniteData<TicketDraftListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.tickets.drafts({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<TicketDraftListResponse>('/ticket-drafts', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: TicketDraftListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useTicketDraft(
  id: string | undefined,
): UseQueryResult<TicketDraftResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['tickets', 'draft', 'disabled'] : queryKeys.tickets.draft(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<TicketDraftResponse>(
        apiPath('/ticket-drafts/{id}', { id: assertDefined(id, 'id') }),
        { schema: TicketDraftResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useTicketInterview(
  id: string | undefined,
  request: InterviewTicketDraftRequest | undefined,
): SseHookState<AgentEvent> {
  const queryClient = useQueryClient();
  const onEvent = useCallback(() => {
    if (id !== undefined) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tickets.draft(id) });
      void queryClient.invalidateQueries({
        queryKey: [...queryKeys.tickets.all, 'draftPreview', id],
      });
    }
  }, [id, queryClient]);
  const path =
    id === undefined || request === undefined
      ? undefined
      : apiPath('/ticket-drafts/{id}/interview', { id });
  return useSsePostStream<AgentEvent>(path, request, onEvent);
}

export function useValidateTicketDraft(): UseMutationResult<
  TicketValidationResponse,
  ApiError,
  { readonly id: string }
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id }) => {
      const result = await client.post<TicketValidationResponse>(
        apiPath('/ticket-drafts/{id}/validate', { id }),
        { schema: TicketValidationResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tickets.draft(id) }),
        queryClient.invalidateQueries({ queryKey: [...queryKeys.tickets.all, 'draftPreview', id] }),
      ]);
    },
  });
}

export type TicketTreeMember = {
  readonly draftId: string;
  readonly draft: TicketDraftResponse;
  readonly preview: TicketPreviewResponse;
};

export type TicketTreeMembersState = {
  readonly members: readonly TicketTreeMember[];
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly isComplete: boolean;
};

/** Loads draft and preview pairs for every child in a publish tree. */
export function useTicketTreeMembers(
  childDraftIds: readonly string[],
  boardId?: string,
): TicketTreeMembersState {
  const client = useApiClient();
  const normalizedBoard =
    boardId !== undefined && boardId.trim().length > 0 ? boardId.trim() : undefined;
  const draftQueries = useQueries({
    queries: childDraftIds.map((id) => ({
      queryKey: queryKeys.tickets.draft(id),
      enabled: childDraftIds.length > 0,
      queryFn: async (): Promise<TicketDraftResponse> => {
        const result = await client.get<TicketDraftResponse>(
          apiPath('/ticket-drafts/{id}', { id }),
          { schema: TicketDraftResponseSchema },
        );
        return unwrap(result);
      },
      retry: queryRetry,
    })),
  });
  const previewQueries = useQueries({
    queries: childDraftIds.map((id) => ({
      queryKey:
        normalizedBoard !== undefined
          ? ([...queryKeys.tickets.draftPreview(id), normalizedBoard] as const)
          : queryKeys.tickets.draftPreview(id),
      enabled: childDraftIds.length > 0,
      queryFn: async (): Promise<TicketPreviewResponse> => {
        const previewQuery: TicketDraftPreviewQuery | undefined =
          normalizedBoard !== undefined ? { boardId: normalizedBoard } : undefined;
        const result = await client.get<TicketPreviewResponse>(
          apiPath('/ticket-drafts/{id}/preview', { id }),
          {
            query: previewQuery,
            schema: TicketPreviewResponseSchema,
          },
        );
        return unwrap(result);
      },
      retry: queryRetry,
    })),
  });
  const isLoading =
    draftQueries.some((query) => query.isLoading) ||
    previewQueries.some((query) => query.isLoading);
  const isError =
    draftQueries.some((query) => query.isError) || previewQueries.some((query) => query.isError);
  const members: TicketTreeMember[] = [];
  for (let index = 0; index < childDraftIds.length; index += 1) {
    const draftId = childDraftIds[index];
    const draft = draftQueries[index]?.data;
    const preview = previewQueries[index]?.data;
    if (draftId !== undefined && draft !== undefined && preview !== undefined) {
      members.push({ draftId, draft, preview });
    }
  }
  const isComplete = childDraftIds.length === 0 || members.length === childDraftIds.length;
  return { members, isLoading, isError, isComplete };
}

export type TicketTreeValidationsState = {
  readonly byDraftId: Readonly<Record<string, TicketValidationResponse>>;
  readonly isLoading: boolean;
  readonly isComplete: boolean;
};

/** Loads validation reports for every child draft in a publish tree. */
export function useTicketTreeValidations(
  childDraftIds: readonly string[],
  enabled: boolean,
): TicketTreeValidationsState {
  const client = useApiClient();
  const queries = useQueries({
    queries: childDraftIds.map((id) => ({
      queryKey: queryKeys.tickets.draftValidation(id),
      enabled: enabled && childDraftIds.length > 0,
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      retry: false,
      queryFn: async (): Promise<TicketValidationResponse> => {
        const result = await client.post<TicketValidationResponse>(
          apiPath('/ticket-drafts/{id}/validate', { id }),
          { schema: TicketValidationResponseSchema },
        );
        return unwrap(result);
      },
    })),
  });
  const isLoading = queries.some((query) => query.isLoading);
  const byDraftId: Record<string, TicketValidationResponse> = {};
  for (let index = 0; index < childDraftIds.length; index += 1) {
    const id = childDraftIds[index];
    const data = queries[index]?.data;
    if (id !== undefined && data !== undefined) {
      byDraftId[id] = data;
    }
  }
  const isComplete =
    childDraftIds.length === 0 || Object.keys(byDraftId).length === childDraftIds.length;
  return { byDraftId, isLoading, isComplete };
}

export function useTicketPreview(
  id: string | undefined,
  boardId?: string,
): UseQueryResult<TicketPreviewResponse, ApiError> {
  const client = useApiClient();
  const previewQuery: TicketDraftPreviewQuery | undefined =
    boardId !== undefined && boardId.trim().length > 0 ? { boardId: boardId.trim() } : undefined;
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['tickets', 'draftPreview', 'disabled']
        : previewQuery?.boardId !== undefined
          ? ([...queryKeys.tickets.draftPreview(id), previewQuery.boardId] as const)
          : queryKeys.tickets.draftPreview(id),
    enabled: id !== undefined,
    placeholderData: (
      previousData: TicketPreviewResponse | undefined,
      previousQuery,
    ): TicketPreviewResponse | undefined => {
      if (id === undefined || previousData === undefined || previousQuery === undefined) {
        return undefined;
      }
      const previousId = previousQuery.queryKey[2];
      return previousId === id ? previousData : undefined;
    },
    queryFn: async () => {
      const result = await client.get<TicketPreviewResponse>(
        apiPath('/ticket-drafts/{id}/preview', { id: assertDefined(id, 'id') }),
        {
          query: previewQuery,
          schema: TicketPreviewResponseSchema,
        },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type PublishTicketDraftVariables = {
  readonly id: string;
} & PublishTicketDraftRequest;

export function usePublishTicketDraft(): UseMutationResult<
  PublishResultResponse,
  ApiError,
  PublishTicketDraftVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<PublishResultResponse>(
        apiPath('/ticket-drafts/{id}/publish', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId: body.approvalId,
          schema: PublishResultResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tickets.draft(id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tickets.drafts() }),
        queryClient.invalidateQueries({ queryKey: [...queryKeys.tickets.all, 'draftPreview', id] }),
      ]);
    },
  });
}

export type UpdateTicketDescriptionVariables = {
  readonly id: string;
  readonly approvalId: string;
};

export function useProposeDescriptionUpdate(): UseMutationResult<
  DescriptionUpdateResponse,
  ApiError,
  UpdateTicketDescriptionVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, approvalId }) => {
      const body: UpdateTicketDescriptionRequest = { approvalId };
      const result = await client.post<DescriptionUpdateResponse>(
        apiPath('/ticket-drafts/{id}/description-update', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId,
          schema: DescriptionUpdateResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tickets.draft(id) }),
        queryClient.invalidateQueries({ queryKey: [...queryKeys.tickets.all, 'linkDrift'] }),
      ]);
    },
  });
}

/** Reads the active ticket provider descriptor; the server resolves the project binding. */
export function useTicketProvider(
  projectSlug?: string,
): UseQueryResult<TicketProviderResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.tickets.ticketProvider(projectSlug),
    queryFn: async () => {
      const result = await client.get<TicketProviderResponse>('/ticket-provider', {
        query: projectSlug === undefined ? undefined : { project: projectSlug },
        schema: TicketProviderDescriptorSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useTicketBoards(
  container: string | undefined,
): UseQueryResult<TicketBoardListResponse, ApiError> {
  const client = useApiClient();
  const query: ListTicketBoardsQuery | undefined =
    container === undefined ? undefined : { container };
  return useApiQuery({
    queryKey:
      container === undefined
        ? ['tickets', 'boards', 'disabled']
        : queryKeys.tickets.ticketBoards(container),
    enabled: container !== undefined,
    queryFn: async () => {
      const result = await client.get<TicketBoardListResponse>('/tickets/boards', {
        query,
        schema: TicketBoardListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useTicketIterations(
  boardId: string | undefined,
): UseQueryResult<TicketIterationListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      boardId === undefined
        ? ['tickets', 'iterations', 'disabled']
        : queryKeys.tickets.ticketIterations(boardId),
    enabled: boardId !== undefined,
    queryFn: async () => {
      const result = await client.get<TicketIterationListResponse>(
        apiPath('/tickets/boards/{id}/iterations', { id: assertDefined(boardId, 'boardId') }),
        { schema: TicketIterationListResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useTicketDrift(
  key: string | undefined,
): UseQueryResult<TicketDriftResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined ? ['tickets', 'linkDrift', 'disabled'] : queryKeys.tickets.linkDrift(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<TicketDriftResponse>(
        apiPath('/ticket-links/{key}/drift', { key: assertDefined(key, 'key') }),
        { schema: TicketDriftResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}
