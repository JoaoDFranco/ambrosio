// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the work API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  AddIntakeSourceRequest,
  AddRunNoteRequest,
  AgentRequestResponse,
  AmendPlanRequest,
  AmendPlanResponse,
  AnswerIntakeQuestionsRequest,
  ApprovePlanRequest,
  CancelRunRequest,
  ChangeIntakeDepthRequest,
  ConfirmIntakeRequest,
  CreateAgentRequestRequest,
  CreatePlanRequest,
  CreateWorkItemRequest,
  DecideGateRequest,
  DecideIntakeToolRequest,
  DiscoverIntakeToolsResponse,
  EventEnvelope,
  ImportWorkItemsRequest,
  ImportWorkItemsResponse,
  IntakeRunResponse,
  IntakeToolListResponse,
  IntakeQuestionSendResponse,
  IntakeToolResponse,
  PlanResponse,
  RunListResponse,
  RunResponse,
  SendIntakeQuestionRequest,
  StartIntakeRequest,
  StartRunRequest,
  WorkItemListResponse,
  WorkItemResponse,
} from '@ambrosio/schemas';
import {
  AgentRequestResponse as AgentRequestResponseSchema,
  AmendPlanResponse as AmendPlanResponseSchema,
  DiscoverIntakeToolsResponse as DiscoverIntakeToolsResponseSchema,
  ImportWorkItemsResponse as ImportWorkItemsResponseSchema,
  IntakeQuestionSendResponse as IntakeQuestionSendResponseSchema,
  IntakeRunResponse as IntakeRunResponseSchema,
  IntakeToolListResponse as IntakeToolListResponseSchema,
  IntakeToolResponse as IntakeToolResponseSchema,
  PlanResponse as PlanResponseSchema,
  RunListResponse as RunListResponseSchema,
  RunResponse as RunResponseSchema,
  WorkItemListResponse as WorkItemListResponseSchema,
  WorkItemResponse as WorkItemResponseSchema,
} from '@ambrosio/schemas';
import type { PageQuery } from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  type InfiniteData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseInfiniteQueryResult,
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
  options: Parameters<typeof useMutation<TData, ApiError, TVariables>>[0],
) => UseMutationResult<TData, ApiError, TVariables>;

export type SseHookStatus = 'connecting' | 'open' | 'closed' | 'error';

export type SseHookState<T> = {
  readonly events: readonly T[];
  readonly status: SseHookStatus;
  readonly lastEventId: string | undefined;
};

export type QueryKeyPrefix = readonly unknown[];

export const INTAKE_SSE_EVENT_TYPES = [
  'intake.started',
  'intake.source_read',
  'intake.question_asked',
  'intake.answered',
  'intake.confirmed',
  'dossier.stale',
] as const;

export type IntakeSseEventType = (typeof INTAKE_SSE_EVENT_TYPES)[number];

export const INTAKE_EVENT_INVALIDATIONS: Record<
  IntakeSseEventType,
  (event: EventEnvelope) => readonly QueryKeyPrefix[]
> = {
  'intake.started': (event) => [queryKeys.work.intake(event.aggregateId)],
  'intake.source_read': (event) => [queryKeys.work.intake(event.aggregateId)],
  'intake.question_asked': (event) => [queryKeys.work.intake(event.aggregateId)],
  'intake.answered': (event) => [queryKeys.work.intake(event.aggregateId)],
  'intake.confirmed': (event) => [queryKeys.work.intake(event.aggregateId)],
  'dossier.stale': (event) => [queryKeys.work.intake(event.aggregateId)],
};

const _intakeCoverage: Record<IntakeSseEventType, unknown> = INTAKE_EVENT_INVALIDATIONS;
for (const name of INTAKE_SSE_EVENT_TYPES) {
  if (_intakeCoverage[name] === undefined) {
    throw new Error(`missing intake SSE invalidation: ${name}`);
  }
}

export const RUN_SSE_EVENT_TYPES = [
  'run.started',
  'run.step.started',
  'run.step.completed',
  'gate.requested',
  'gate.decided',
  'note.added',
  'run.completed',
  'run.cancelled',
] as const;

export type RunSseEventType = (typeof RUN_SSE_EVENT_TYPES)[number];

export const RUN_EVENT_INVALIDATIONS: Record<
  RunSseEventType,
  (event: EventEnvelope) => readonly QueryKeyPrefix[]
> = {
  'run.started': (event) => [queryKeys.work.run(event.aggregateId), queryKeys.work.runs()],
  'run.step.started': (event) => [queryKeys.work.run(event.aggregateId)],
  'run.step.completed': (event) => [queryKeys.work.run(event.aggregateId)],
  'gate.requested': (event) => [queryKeys.work.run(event.aggregateId)],
  'gate.decided': (event) => [queryKeys.work.run(event.aggregateId)],
  'note.added': (event) => [queryKeys.work.run(event.aggregateId)],
  'run.completed': (event) => [queryKeys.work.run(event.aggregateId), queryKeys.work.runs()],
  'run.cancelled': (event) => [queryKeys.work.run(event.aggregateId), queryKeys.work.runs()],
};

const _runCoverage: Record<RunSseEventType, unknown> = RUN_EVENT_INVALIDATIONS;
for (const name of RUN_SSE_EVENT_TYPES) {
  if (_runCoverage[name] === undefined) {
    throw new Error(`missing run SSE invalidation: ${name}`);
  }
}

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

function isStalePrecondition(error: ApiError): boolean {
  return error.code === 'stale' || error.code === 'precondition_failed';
}

function invalidateFromSse(
  queryClient: QueryClient,
  map: Record<string, (event: EventEnvelope) => readonly QueryKeyPrefix[]>,
  envelope: EventEnvelope,
): void {
  const rule = map[envelope.type];
  if (rule === undefined) {
    return;
  }
  for (const key of rule(envelope)) {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

function useSseGetStream<T>(
  path: string | undefined,
  onEnvelope?: (envelope: EventEnvelope) => void,
): SseHookState<T> {
  const [events, setEvents] = useState<readonly T[]>([]);
  const [status, setStatus] = useState<SseHookStatus>('connecting');
  const [lastEventId, setLastEventId] = useState<string | undefined>();

  useEffect(() => {
    if (path === undefined) {
      setStatus('closed');
      return;
    }
    setEvents([]);
    setStatus('connecting');
    const subscription = subscribeSse<T>({
      path,
      onEvent: (event: SseEvent<T>) => {
        setStatus('open');
        if (event.id !== undefined) {
          setLastEventId(event.id);
        }
        setEvents((prev) => [...prev, event.data]);
        if (onEnvelope !== undefined) {
          const maybe = event.data as EventEnvelope;
          if (typeof maybe === 'object' && maybe !== null && typeof maybe.type === 'string') {
            onEnvelope(maybe);
          }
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
  }, [path, onEnvelope]);

  return { events, status, lastEventId };
}

export function useCreateWorkItem(): UseMutationResult<
  WorkItemResponse,
  ApiError,
  CreateWorkItemRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<WorkItemResponse>('/work-items', {
        body: variables as unknown as Record<string, unknown>,
        schema: WorkItemResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.workItems() });
    },
  });
}

export function useWorkItems(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<WorkItemListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.work.workItems({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<WorkItemListResponse>('/work-items', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: WorkItemListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useWorkItem(id: string | undefined): UseQueryResult<WorkItemResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['work', 'workItem', 'disabled'] : queryKeys.work.workItem(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<WorkItemResponse>(
        apiPath('/work-items/{id}', { id: assertDefined(id, 'id') }),
        { schema: WorkItemResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useImportWorkItems(): UseMutationResult<
  ImportWorkItemsResponse,
  ApiError,
  ImportWorkItemsRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ImportWorkItemsResponse>('/work-items/import', {
        body: variables as unknown as Record<string, unknown>,
        schema: ImportWorkItemsResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.workItems() });
    },
  });
}

export type StartIntakeVariables = { readonly workItemId: string } & StartIntakeRequest;

export function useStartIntake(): UseMutationResult<
  IntakeRunResponse,
  ApiError,
  StartIntakeVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ workItemId, depth }) => {
      const body: StartIntakeRequest = depth === undefined ? {} : { depth };
      const result = await client.post<IntakeRunResponse>(
        apiPath('/work-items/{id}/intake', { id: workItemId }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: IntakeRunResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.workItem(data.workItemId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(data.id) }),
      ]);
    },
  });
}

export function useIntake(id: string | undefined): UseQueryResult<IntakeRunResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['work', 'intake', 'disabled'] : queryKeys.work.intake(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<IntakeRunResponse>(
        apiPath('/intake/{id}', { id: assertDefined(id, 'id') }),
        { schema: IntakeRunResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useIntakeEvents(id: string | undefined): SseHookState<EventEnvelope> {
  const queryClient = useQueryClient();
  const onEnvelope = useCallback(
    (envelope: EventEnvelope) => {
      invalidateFromSse(queryClient, INTAKE_EVENT_INVALIDATIONS, envelope);
    },
    [queryClient],
  );
  const path = id === undefined ? undefined : apiPath('/intake/{id}/events', { id });
  return useSseGetStream<EventEnvelope>(path, onEnvelope);
}

export type AnswerIntakeQuestionsVariables = {
  readonly id: string;
} & AnswerIntakeQuestionsRequest;

export function useAnswerIntakeQuestions(): UseMutationResult<
  IntakeRunResponse,
  ApiError,
  AnswerIntakeQuestionsVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<IntakeRunResponse>(apiPath('/intake/{id}/answers', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: IntakeRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(data.id) });
    },
  });
}

export type SendIntakeQuestionVariables = {
  readonly id: string;
  readonly questionId: string;
  readonly approvalId: string;
} & SendIntakeQuestionRequest;

export function useSendIntakeQuestion(): UseMutationResult<
  IntakeQuestionSendResponse,
  ApiError,
  SendIntakeQuestionVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, questionId, approvalId, ...body }) => {
      const result = await client.post<IntakeQuestionSendResponse>(
        apiPath('/intake/{id}/questions/{questionId}/send', { id, questionId }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId,
          schema: IntakeQuestionSendResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(id) });
    },
  });
}

export type AddIntakeSourceVariables = { readonly id: string } & AddIntakeSourceRequest;

export function useAddIntakeSource(): UseMutationResult<
  IntakeRunResponse,
  ApiError,
  AddIntakeSourceVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<IntakeRunResponse>(apiPath('/intake/{id}/sources', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: IntakeRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(data.id) });
    },
  });
}

export type ChangeIntakeDepthVariables = { readonly id: string } & ChangeIntakeDepthRequest;

export function useChangeIntakeDepth(): UseMutationResult<
  IntakeRunResponse,
  ApiError,
  ChangeIntakeDepthVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, depth, reason }) => {
      const result = await client.post<IntakeRunResponse>(apiPath('/intake/{id}/depth', { id }), {
        body: { depth, reason } as unknown as Record<string, unknown>,
        schema: IntakeRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(data.id) });
    },
  });
}

export type ConfirmIntakeVariables = { readonly id: string } & ConfirmIntakeRequest;

export function useConfirmIntake(): UseMutationResult<
  IntakeRunResponse,
  ApiError,
  ConfirmIntakeVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, specHash, dossierHash, approvalId }) => {
      const result = await client.post<IntakeRunResponse>(apiPath('/intake/{id}/confirm', { id }), {
        body: { specHash, dossierHash } as unknown as Record<string, unknown>,
        approvalId,
        schema: IntakeRunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.workItem(data.workItemId) }),
      ]);
    },
    onError: (error, variables) => {
      if (isApiError(error) && isStalePrecondition(error)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(variables.id) });
      }
    },
  });
}

export function useIntakeTools(): UseQueryResult<IntakeToolListResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.work.intakeTools(),
    queryFn: async () => {
      const result = await client.get<IntakeToolListResponse>('/intake-tools', {
        schema: IntakeToolListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useDiscoverIntakeTools(): UseMutationResult<
  DiscoverIntakeToolsResponse,
  ApiError,
  void
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async () => {
      const result = await client.post<DiscoverIntakeToolsResponse>('/intake-tools/discover', {
        schema: DiscoverIntakeToolsResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intakeTools() });
    },
  });
}

export type DecideIntakeToolVariables = { readonly id: string } & DecideIntakeToolRequest;

export function useDecideIntakeTool(): UseMutationResult<
  IntakeToolResponse,
  ApiError,
  DecideIntakeToolVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<IntakeToolResponse>(
        apiPath('/intake-tools/{id}/decision', { id }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: IntakeToolResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.intakeTools() });
    },
  });
}

export type CreatePlanVariables = { readonly workItemId: string } & CreatePlanRequest;

export function useCreatePlan(): UseMutationResult<PlanResponse, ApiError, CreatePlanVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ workItemId, ...body }) => {
      const result = await client.post<PlanResponse>(
        apiPath('/work-items/{id}/plans', { id: workItemId }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: PlanResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data, { workItemId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.plan(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.workItem(workItemId) }),
      ]);
    },
  });
}

export function usePlan(id: string | undefined): UseQueryResult<PlanResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['work', 'plan', 'disabled'] : queryKeys.work.plan(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<PlanResponse>(
        apiPath('/plans/{id}', { id: assertDefined(id, 'id') }),
        { schema: PlanResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type AmendPlanVariables = { readonly id: string } & AmendPlanRequest;

export function useAmendPlan(): UseMutationResult<AmendPlanResponse, ApiError, AmendPlanVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.patch<AmendPlanResponse>(apiPath('/plans/{id}', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: AmendPlanResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.plan(data.plan.id) });
    },
  });
}

export type ApprovePlanVariables = { readonly id: string } & ApprovePlanRequest;

export function useApprovePlan(): UseMutationResult<PlanResponse, ApiError, ApprovePlanVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, planHash, approvalId }) => {
      const result = await client.post<PlanResponse>(apiPath('/plans/{id}/approve', { id }), {
        body: { planHash } as unknown as Record<string, unknown>,
        approvalId,
        schema: PlanResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.plan(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.workItems() }),
      ]);
    },
    onError: (error, variables) => {
      if (isApiError(error) && isStalePrecondition(error)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.work.plan(variables.id) });
      }
    },
  });
}

export type CreateAgentRequestVariables = {
  readonly workItemId: string;
} & CreateAgentRequestRequest;

export function useCreateAgentRequest(): UseMutationResult<
  AgentRequestResponse,
  ApiError,
  CreateAgentRequestVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ workItemId, ...body }) => {
      const result = await client.post<AgentRequestResponse>(
        apiPath('/work-items/{id}/agent-requests', { id: workItemId }),
        {
          body: body as unknown as Record<string, unknown>,
          schema: AgentRequestResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { workItemId }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.workItem(workItemId) });
    },
  });
}

export function useStartRun(): UseMutationResult<RunResponse, ApiError, StartRunRequest> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<RunResponse>('/runs', {
        body: variables as unknown as Record<string, unknown>,
        schema: RunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.runs() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.run(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.workItem(data.workItemId) }),
      ]);
    },
  });
}

export function useRuns(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<RunListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.work.runs({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<RunListResponse>('/runs', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: RunListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useRun(id: string | undefined): UseQueryResult<RunResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['work', 'run', 'disabled'] : queryKeys.work.run(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<RunResponse>(
        apiPath('/runs/{id}', { id: assertDefined(id, 'id') }),
        { schema: RunResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useRunEvents(id: string | undefined): SseHookState<EventEnvelope> {
  const queryClient = useQueryClient();
  const onEnvelope = useCallback(
    (envelope: EventEnvelope) => {
      invalidateFromSse(queryClient, RUN_EVENT_INVALIDATIONS, envelope);
    },
    [queryClient],
  );
  const path = id === undefined ? undefined : apiPath('/runs/{id}/events', { id });
  return useSseGetStream<EventEnvelope>(path, onEnvelope);
}

export type DecideGateVariables = {
  readonly id: string;
  readonly gateId: string;
  readonly approvalId?: string;
} & DecideGateRequest;

export function useDecideGate(): UseMutationResult<RunResponse, ApiError, DecideGateVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, gateId, approvalId, ...body }) => {
      const result = await client.post<RunResponse>(
        apiPath('/runs/{id}/gates/{gateId}/decision', { id, gateId }),
        {
          body: body as unknown as Record<string, unknown>,
          approvalId,
          schema: RunResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.run(data.id) });
    },
  });
}

export type AddRunNoteVariables = { readonly id: string } & AddRunNoteRequest;

export function useAddRunNote(): UseMutationResult<RunResponse, ApiError, AddRunNoteVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<RunResponse>(apiPath('/runs/{id}/notes', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: RunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.work.run(data.id) });
    },
  });
}

export type CancelRunVariables = { readonly id: string } & CancelRunRequest;

export function useCancelRun(): UseMutationResult<RunResponse, ApiError, CancelRunVariables> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<RunResponse>(apiPath('/runs/{id}/cancel', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: RunResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.work.run(data.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.work.runs() }),
      ]);
    },
  });
}
