// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the knowledge API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  BookExportFormat,
  BookOutlineResponse,
  BookPageResponse,
  BookShelvesResponse,
  ClaimCheckListResponse,
  Contest,
  ContestListResponse,
  CreateExplainerRequest,
  CreateSourceRequest,
  DreamEventType,
  DreamRunStartedResponse,
  DreamStatusResponse,
  ExplainerResponse,
  IngestProposalListResponse,
  IngestRequestFields,
  IngestResponse,
  LibraryBookListResponse,
  LibraryBookResponse,
  ListClaimsQuery,
  ListContestsQuery,
  ListLibraryBooksQuery,
  ListProposalsQuery,
  ListUnitsQuery,
  MaintenanceReportListResponse,
  MountProjectBookRequest,
  ProjectBookMountResponse,
  PromoteExplainerRequest,
  ProposalListResponse,
  ProposalResponse,
  ResolveContestRequest,
  SourceResponse,
  StartDreamStageRunRequest,
  StartSweepRequest,
  SweepRunResponse,
  TopicPageResponse,
  UnitHistoryResponse,
  UnitListResponse,
  UnitResponse,
  UpdateBookOutlineRequest,
  UseLedgerListResponse,
} from '@ambrosio/schemas';
import {
  BookOutlineResponse as BookOutlineResponseSchema,
  BookPageResponse as BookPageResponseSchema,
  BookShelvesResponse as BookShelvesResponseSchema,
  ClaimCheckListResponse as ClaimCheckListResponseSchema,
  ContestListResponse as ContestListResponseSchema,
  ContestSchema,
  DreamRunStartedResponse as DreamRunStartedResponseSchema,
  DreamStatusResponse as DreamStatusResponseSchema,
  ExplainerResponse as ExplainerResponseSchema,
  IngestProposalListResponse as IngestProposalListResponseSchema,
  IngestResponse as IngestResponseSchema,
  LibraryBookListResponse as LibraryBookListResponseSchema,
  LibraryBookResponse as LibraryBookResponseSchema,
  MaintenanceReportListResponse as MaintenanceReportListResponseSchema,
  ProjectBookMountResponse as ProjectBookMountResponseSchema,
  ProposalListResponse as ProposalListResponseSchema,
  ProposalResponse as ProposalResponseSchema,
  SourceResponse as SourceResponseSchema,
  SweepRunResponse as SweepRunResponseSchema,
  TopicPageResponse as TopicPageResponseSchema,
  UnitHistoryResponse as UnitHistoryResponseSchema,
  UnitListResponse as UnitListResponseSchema,
  UnitResponse as UnitResponseSchema,
  UseLedgerListResponse as UseLedgerListResponseSchema,
} from '@ambrosio/schemas';
import { useEffect, useState } from 'react';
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
import { subscribeSse, type SseEvent } from '../sse';
import { getActiveWorkspaceSlug, useWorkspaceSlug } from '../workspace';
import type { SseHookStatus } from './platform';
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

/**
 * Untrusted HTML from the explainer export route. Only {@link SandboxedFrame} may render this
 * string; these hooks never inject it into the DOM.
 */
export type UntrustedExplainerHtml = string;

export function useCreateSource(): UseMutationResult<
  SourceResponse,
  ApiError,
  CreateSourceRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<SourceResponse>('/sources', {
        body: variables as unknown as Record<string, unknown>,
        schema: SourceResponseSchema,
      });
      return unwrap(result);
    },
  });
}

export function useUnits(
  params?: ListUnitsQuery,
): UseInfiniteQueryResult<InfiniteData<UnitListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.units({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<UnitListResponse>('/units', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: UnitListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useUnit(key: string | undefined): UseQueryResult<UnitResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: key === undefined ? ['knowledge', 'unit', 'disabled'] : queryKeys.knowledge.unit(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<UnitResponse>(
        apiPath('/units/{key}', { key: assertDefined(key, 'key') }),
        { schema: UnitResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useUnitHistory(
  key: string | undefined,
): UseQueryResult<UnitHistoryResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined
        ? ['knowledge', 'unitHistory', 'disabled']
        : queryKeys.knowledge.unitHistory(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<UnitHistoryResponse>(
        apiPath('/units/{key}/history', { key: assertDefined(key, 'key') }),
        { schema: UnitHistoryResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useTopic(key: string | undefined): UseQueryResult<TopicPageResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined ? ['knowledge', 'topic', 'disabled'] : queryKeys.knowledge.topic(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<TopicPageResponse>(
        apiPath('/topics/{key}', { key: assertDefined(key, 'key') }),
        { schema: TopicPageResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useProposals(
  params?: ListProposalsQuery,
): UseInfiniteQueryResult<InfiniteData<ProposalListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.proposals({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<ProposalListResponse>('/proposals', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: ProposalListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

/**
 * Decision bodies as the server route accepts them. Accept, edit and merge are bound to the base
 * revision and payload hash the reviewer was shown; reject is bound the same way.
 */
export type DecideProposalBody =
  | {
      readonly decision: 'accept';
      readonly baseRev: number;
      readonly payloadHash: string;
      readonly groundTruthSha?: string;
      readonly note?: string;
    }
  | {
      readonly decision: 'reject';
      readonly baseRev: number;
      readonly payloadHash: string;
      readonly groundTruthSha?: string;
      readonly reason?: string;
    }
  | {
      readonly decision: 'edit';
      readonly statement: string;
      readonly body: string;
      readonly baseRev: number;
      readonly payloadHash: string;
      readonly groundTruthSha?: string;
      readonly note?: string;
    }
  | {
      readonly decision: 'merge';
      readonly intoUnitKey: string;
      readonly baseRev: number;
      readonly payloadHash: string;
      readonly groundTruthSha?: string;
      readonly note?: string;
    };

export type DecideProposalVariables = { readonly id: string } & DecideProposalBody;

export function useDecideProposal(): UseMutationResult<
  ProposalResponse,
  ApiError,
  DecideProposalVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<ProposalResponse>(
        apiPath('/proposals/{id}/decision', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ProposalResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      const unitKey = data.proposal.target;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.proposals() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.units() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.unit(unitKey) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.unitHistory(unitKey) }),
      ]);
    },
  });
}

export type IngestVariables = { readonly file: File; readonly fields: IngestRequestFields };

export function useIngest(): UseMutationResult<IngestResponse, ApiError, IngestVariables> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ file, fields }) => {
      const formData = new FormData();
      formData.append('file', file);
      if (fields.sourceId !== undefined) {
        formData.append('sourceId', fields.sourceId);
      }
      if (fields.note !== undefined) {
        formData.append('note', fields.note);
      }
      const result = await client.post<IngestResponse>('/ingest', {
        formData,
        schema: IngestResponseSchema,
      });
      return unwrap(result);
    },
  });
}

export function useIngestProposals(
  id: string | undefined,
  params?: { readonly limit?: number; readonly cursor?: string },
): UseInfiniteQueryResult<InfiniteData<IngestProposalListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey:
      id === undefined
        ? ['knowledge', 'ingestProposals', 'disabled']
        : queryKeys.knowledge.ingestProposals(id, { limit }),
    enabled: id !== undefined,
    initialPageParam: params?.cursor,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<IngestProposalListResponse>(
        apiPath('/ingest/{id}/proposals', { id: assertDefined(id, 'id') }),
        {
          query: { limit, cursor: pageParam as string | undefined },
          schema: IngestProposalListResponseSchema,
        },
      );
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useBookShelves(): UseQueryResult<BookShelvesResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.knowledge.bookShelves(),
    queryFn: async () => {
      const result = await client.get<BookShelvesResponse>('/book/shelves', {
        schema: BookShelvesResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useBookPage(
  unitId: string | undefined,
): UseQueryResult<BookPageResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      unitId === undefined
        ? ['knowledge', 'bookPage', 'disabled']
        : queryKeys.knowledge.bookPage(unitId),
    enabled: unitId !== undefined,
    queryFn: async () => {
      const result = await client.get<BookPageResponse>(
        apiPath('/book/pages/{unitId}', { unitId: assertDefined(unitId, 'unitId') }),
        { schema: BookPageResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type UpdateBookOutlineVariables = { readonly key: string } & UpdateBookOutlineRequest;

export function useUpdateBookOutline(): UseMutationResult<
  BookOutlineResponse,
  ApiError,
  UpdateBookOutlineVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, ...body }) => {
      const result = await client.put<BookOutlineResponse>(
        apiPath('/book/books/{key}/outline', { key }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: BookOutlineResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.bookOutline(key) });
    },
  });
}

export function useCreateExplainer(): UseMutationResult<
  ExplainerResponse,
  ApiError,
  CreateExplainerRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ExplainerResponse>('/explainers', {
        body: variables as unknown as Record<string, unknown>,
        schema: ExplainerResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.explainers() });
    },
  });
}

export function useExplainer(id: string | undefined): UseQueryResult<ExplainerResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined ? ['knowledge', 'explainer', 'disabled'] : queryKeys.knowledge.explainer(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ExplainerResponse>(
        apiPath('/explainers/{id}', { id: assertDefined(id, 'id') }),
        { schema: ExplainerResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useExplainerExportHtml(
  id: string | undefined,
): UseQueryResult<UntrustedExplainerHtml, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['knowledge', 'explainerHtml', 'disabled']
        : [...queryKeys.knowledge.explainer(id), 'html'],
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<UntrustedExplainerHtml>(
        apiPath('/explainers/{id}/export.html', { id: assertDefined(id, 'id') }),
        { responseType: 'text' },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type PromoteExplainerVariables = { readonly id: string } & PromoteExplainerRequest;

export function usePromoteExplainer(): UseMutationResult<
  ProposalResponse,
  ApiError,
  PromoteExplainerVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<ProposalResponse>(
        apiPath('/explainers/{id}/promote', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ProposalResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data, { id }) => {
      const unitKey = data.proposal.target;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.explainer(id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.proposals() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.unit(unitKey) }),
      ]);
    },
  });
}

export function useClaims(
  params?: ListClaimsQuery,
): UseInfiniteQueryResult<InfiniteData<ClaimCheckListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.claims({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<ClaimCheckListResponse>('/claims', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: ClaimCheckListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useStartSweep(): UseMutationResult<SweepRunResponse, ApiError, StartSweepRequest> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<SweepRunResponse>('/sweeps', {
        body: variables as unknown as Record<string, unknown>,
        schema: SweepRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.sweeps() });
    },
  });
}

export function useMaintenanceReports(): UseInfiniteQueryResult<
  InfiniteData<MaintenanceReportListResponse>,
  ApiError
> {
  const client = useApiClient();
  const limit = clampLimit(undefined);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.maintenanceReports({ limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<MaintenanceReportListResponse>('/maintenance/reports', {
        query: { limit, cursor: pageParam as string | undefined },
        schema: MaintenanceReportListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useContests(
  params?: ListContestsQuery,
): UseInfiniteQueryResult<InfiniteData<ContestListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.contests({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<ContestListResponse>('/contests', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: ContestListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useContest(id: string | undefined): UseQueryResult<Contest, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined ? ['knowledge', 'contest', 'disabled'] : queryKeys.knowledge.contest(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<Contest>(
        apiPath('/contests/{id}', { id: assertDefined(id, 'id') }),
        { schema: ContestSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type ResolveContestVariables = { readonly id: string } & ResolveContestRequest;

export function useResolveContest(): UseMutationResult<Contest, ApiError, ResolveContestVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<Contest>(apiPath('/contests/{id}/resolution', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: ContestSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data, { id }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.contests() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.contest(id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.proposals() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.unit(data.unitKey) }),
      ]);
    },
  });
}

export function useDreamStatus(): UseQueryResult<DreamStatusResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.knowledge.dreamStatus(),
    queryFn: async () => {
      const result = await client.get<DreamStatusResponse>('/dream/status', {
        schema: DreamStatusResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useStartDreamRun(): UseMutationResult<
  DreamRunStartedResponse,
  ApiError,
  StartDreamStageRunRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<DreamRunStartedResponse>('/dream/runs', {
        body: variables as unknown as Record<string, unknown>,
        schema: DreamRunStartedResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.dreamStatus() });
    },
  });
}

function useDreamStateChange(
  path: '/dream/pause' | '/dream/resume',
): UseMutationResult<DreamStatusResponse, ApiError, void> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async () => {
      const result = await client.post<DreamStatusResponse>(path, {
        body: {},
        schema: DreamStatusResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      queryClient.setQueryData(queryKeys.knowledge.dreamStatus(), data);
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.dreamStatus() });
    },
  });
}

export function usePauseDream(): UseMutationResult<DreamStatusResponse, ApiError, void> {
  return useDreamStateChange('/dream/pause');
}

export function useResumeDream(): UseMutationResult<DreamStatusResponse, ApiError, void> {
  return useDreamStateChange('/dream/resume');
}

/** One server-sent Dream event; the payload is data for display only. */
export type DreamStreamEvent = {
  readonly id?: string;
  readonly type: DreamEventType;
  readonly data: unknown;
};

export type DreamStreamState = {
  readonly events: readonly DreamStreamEvent[];
  readonly status: SseHookStatus;
};

const DREAM_EVENT_TYPE_SET: ReadonlySet<string> = new Set<DreamEventType>([
  'stage_started',
  'stage_committed',
  'paused',
  'completed',
  'failed',
]);

function isDreamEventType(value: string): value is DreamEventType {
  return DREAM_EVENT_TYPE_SET.has(value);
}

/** Live Dream progress over the Dream event stream. Events of unknown type are ignored. */
export function useDreamEvents(enabled = true): DreamStreamState {
  const queryClient = useQueryClient();
  const providerSlug = useWorkspaceSlug();
  const [events, setEvents] = useState<readonly DreamStreamEvent[]>([]);
  const [status, setStatus] = useState<SseHookStatus>('connecting');

  useEffect(() => {
    const activeSlug = getActiveWorkspaceSlug();
    if (!enabled || (activeSlug !== undefined && activeSlug !== providerSlug)) {
      setStatus('closed');
      return;
    }
    setEvents([]);
    setStatus('connecting');
    const subscription = subscribeSse<unknown>({
      path: '/dream/events',
      onEvent: (event: SseEvent<unknown>) => {
        setStatus('open');
        if (!isDreamEventType(event.type)) {
          return;
        }
        setEvents((prev) => [
          ...prev,
          { id: event.id, type: event.type as DreamEventType, data: event.data },
        ]);
        void queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.dreamStatus() });
        if (event.type === 'completed') {
          void queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.proposals() });
        }
      },
      onError: () => {
        setStatus('error');
      },
    });
    return () => {
      subscription.close();
      setStatus('closed');
    };
  }, [enabled, providerSlug, queryClient]);

  return { events, status };
}

export function useLibraryBooks(
  params?: ListLibraryBooksQuery,
): UseInfiniteQueryResult<InfiniteData<LibraryBookListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.knowledge.libraryBooks({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<LibraryBookListResponse>('/library/books', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: LibraryBookListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useLibraryBook(
  key: string | undefined,
): UseQueryResult<LibraryBookResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined
        ? ['knowledge', 'libraryBook', 'disabled']
        : queryKeys.knowledge.libraryBook(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<LibraryBookResponse>(
        apiPath('/library/books/{key}', { key: assertDefined(key, 'key') }),
        { schema: LibraryBookResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/**
 * Server-rendered book export in one format. The HTML variant is untrusted and may only reach the
 * page through {@link SandboxedFrame}; the Markdown variant goes through the sanitising renderer.
 */
export function useLibraryBookExport(
  key: string | undefined,
  format: BookExportFormat,
  astHash: string | undefined,
): UseQueryResult<string, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      key === undefined || astHash === undefined
        ? ['knowledge', 'libraryExport', 'disabled']
        : queryKeys.knowledge.libraryExport(key, format, astHash),
    enabled: key !== undefined && astHash !== undefined,
    queryFn: async () => {
      const result = await client.get<string>(
        apiPath('/library/books/{key}/export', { key: assertDefined(key, 'key') }),
        { query: { format }, responseType: 'text' },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type MountProjectBookVariables = { readonly slug: string } & MountProjectBookRequest;

export function useMountProjectBook(): UseMutationResult<
  ProjectBookMountResponse,
  ApiError,
  MountProjectBookVariables
> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ slug, ...body }) => {
      const result = await client.post<ProjectBookMountResponse>(
        apiPath('/projects/{slug}/book-mounts', { slug }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: ProjectBookMountResponseSchema,
        },
      );
      return unwrap(result);
    },
  });
}

/** Outcome checks recorded for a unit. These are uses of the unit, never evidence for it. */
export function useUseLedger(
  unit: string | undefined,
): UseQueryResult<UseLedgerListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      unit === undefined
        ? ['knowledge', 'useLedger', 'disabled']
        : queryKeys.knowledge.useLedger(unit),
    enabled: unit !== undefined,
    queryFn: async () => {
      const result = await client.get<UseLedgerListResponse>('/use-ledger', {
        query: { unit: assertDefined(unit, 'unit'), limit: clampLimit(undefined) },
        schema: UseLedgerListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}
