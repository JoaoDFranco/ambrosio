// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the platform API module routes. */

import { clampLimit, EVENT_TYPES, type EventType } from '@ambrosio/kernel';
import type {
  ApplyEcosystemRequest,
  ApprovalResponse,
  AuditListResponse,
  BackupListResponse,
  BackupResponse,
  BakeoffResponse,
  ChatSessionResponse,
  CreateApprovalRequest,
  CreateBackupRequest,
  CreateBakeoffRequest,
  CreateChatRequest,
  CreateChatTurnRequest,
  CreateEcosystemScanRequest,
  CreateExportRequest,
  CreateImportRequest,
  CreateOutboxMessageRequest,
  CreateSqlQuestionRequest,
  EcosystemApplyResponse,
  EcosystemScanResponse,
  EventEnvelope,
  ExportListResponse,
  ExportResponse,
  HealthResponse,
  ImportResponse,
  ListAuditQuery,
  ModelsResponse,
  OutboxListResponse,
  OutboxMessageResponse,
  PageQuery,
  RecordEcosystemDecisionsRequest,
  RestoreEcosystemRequest,
  SendOutboxMessageResponse,
  SettingsResponse,
  SqlQueryResponse,
  SqlResultResponse,
  TogglesResponse,
  UpdateSettingsRequest,
} from '@ambrosio/schemas';
import type { AgentEvent } from '@ambrosio/schemas';
import {
  ApprovalResponse as ApprovalResponseSchema,
  AuditListResponse as AuditListResponseSchema,
  BackupListResponse as BackupListResponseSchema,
  BackupResponse as BackupResponseSchema,
  BakeoffResponse as BakeoffResponseSchema,
  ChatSessionResponse as ChatSessionResponseSchema,
  EcosystemApplyResponse as EcosystemApplyResponseSchema,
  EcosystemScanResponse as EcosystemScanResponseSchema,
  ExportListResponse as ExportListResponseSchema,
  ExportResponse as ExportResponseSchema,
  HealthResponse as HealthResponseSchema,
  ImportResponse as ImportResponseSchema,
  ModelsResponse as ModelsResponseSchema,
  OutboxListResponse as OutboxListResponseSchema,
  OutboxMessageResponse as OutboxMessageResponseSchema,
  SendOutboxMessageResponse as SendOutboxMessageResponseSchema,
  SettingsResponse as SettingsResponseSchema,
  SqlQueryResponse as SqlQueryResponseSchema,
  SqlResultResponse as SqlResultResponseSchema,
  TogglesResponse as TogglesResponseSchema,
} from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { subscribeSse, type SseEvent } from '../sse';
import { assertDefined, unwrap, useApiClient } from './shared';

export { useWorkspaces } from './workspaces';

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

export type QueryKeyPrefix = readonly unknown[];

export type EventInvalidationRule = readonly QueryKeyPrefix[];

function keys(...prefixes: readonly QueryKeyPrefix[]): EventInvalidationRule {
  return prefixes;
}

const knowledgeUnit = [...queryKeys.knowledge.all, 'unit'] as const;
const knowledgeUnitHistory = [...queryKeys.knowledge.all, 'unitHistory'] as const;
const ticketDraft = [...queryKeys.tickets.all, 'draft'] as const;
const ticketDraftPreview = [...queryKeys.tickets.all, 'draftPreview'] as const;
const ticketLinkDrift = [...queryKeys.tickets.all, 'linkDrift'] as const;
const workItem = [...queryKeys.work.all, 'workItem'] as const;
const workIntake = [...queryKeys.work.all, 'intake'] as const;
const workPlans = [...queryKeys.work.all, 'plans'] as const;
const workPlan = [...queryKeys.work.all, 'plan'] as const;
const workRun = [...queryKeys.work.all, 'run'] as const;
const reviewPr = [...queryKeys.reviews.all, 'pr'] as const;
const review = [...queryKeys.reviews.all, 'review'] as const;
const reviewFindings = [...queryKeys.reviews.all, 'reviewFindings'] as const;
const externalReview = [...queryKeys.reviews.all, 'externalReview'] as const;
const externalReviewDrafts = [...queryKeys.reviews.all, 'externalReviewDrafts'] as const;
const externalReviewFollowUps = [...queryKeys.reviews.all, 'externalReviewFollowUps'] as const;
const blueprintEffective = [...queryKeys.blueprints.all, 'effective'] as const;
const blueprintAgent = [...queryKeys.blueprints.all, 'agent'] as const;
const blueprintAgentBag = [...queryKeys.blueprints.all, 'agentBag'] as const;
const blueprintAgentBagReferences = [...queryKeys.blueprints.all, 'agentBagReferences'] as const;
const blueprintReferenceHistory = [...queryKeys.blueprints.all, 'referenceHistory'] as const;
const learningDigests = [...queryKeys.learning.all, 'digests'] as const;
const knowledgeChangeRefresh = keys(
  queryKeys.knowledge.proposals(),
  queryKeys.knowledge.units(),
  knowledgeUnit,
  knowledgeUnitHistory,
);
const knowledgeUnitRefresh = keys(queryKeys.knowledge.units(), knowledgeUnit, knowledgeUnitHistory);
const platformApproval = [...queryKeys.platform.all, 'approval'] as const;
const platformEcosystemScan = [...queryKeys.platform.all, 'ecosystemScan'] as const;

/**
 * Maps each domain event type to query key prefixes the global stream should refresh.
 * Event aggregate ids do not always match the ids the key factories take (some are
 * `key@version` composites or fixed labels), so entity queries are refreshed by family prefix.
 */
export const EVENT_INVALIDATIONS: Record<EventType, EventInvalidationRule> = {
  'source.ingested': keys(queryKeys.knowledge.units()),
  'proposal.created': keys(queryKeys.knowledge.proposals()),
  'proposal.decided': keys(
    queryKeys.knowledge.proposals(),
    queryKeys.knowledge.units(),
    knowledgeUnit,
    knowledgeUnitHistory,
  ),
  'ku.revised': keys(queryKeys.knowledge.units(), knowledgeUnit, knowledgeUnitHistory),
  'ticket.validated': keys(ticketDraft, ticketDraftPreview),
  'ticket.published': keys(queryKeys.tickets.drafts(), ticketDraft),
  'ticket.placed': keys(queryKeys.tickets.drafts(), ticketDraft),
  'ticket.drifted': keys(ticketLinkDrift),
  'work.created': keys(queryKeys.work.workItems()),
  'work.imported': keys(queryKeys.work.workItems()),
  'work.state_changed': keys(queryKeys.work.workItems(), workItem),
  'intake.started': keys(workIntake),
  'intake.source_read': keys(workIntake),
  'intake.question_asked': keys(workIntake),
  'intake.answered': keys(workIntake),
  'intake.confirmed': keys(workIntake),
  'dossier.stale': keys(workIntake),
  'plan.proposed': keys(workPlans, workPlan),
  'plan.approved': keys(workPlans, workPlan),
  'plan.stale': keys(workPlans, workPlan),
  'agent_request.recorded': keys(workItem),
  'run.started': keys(queryKeys.work.runs(), workRun),
  'run.step.started': keys(queryKeys.work.runs(), workRun),
  'run.step.completed': keys(queryKeys.work.runs(), workRun),
  'run.completed': keys(queryKeys.work.runs(), workRun),
  'run.cancelled': keys(queryKeys.work.runs(), workRun),
  'gate.requested': keys(queryKeys.work.runs(), workRun),
  'gate.decided': keys(queryKeys.work.runs(), workRun),
  'note.added': keys(workRun),
  'pr.detected': keys(queryKeys.reviews.prs()),
  'pr.synced': keys(queryKeys.reviews.prs(), reviewPr),
  'pr.dependency_changed': keys(queryKeys.reviews.prGraph(), queryKeys.reviews.prDependencies()),
  'review.completed': keys(review, reviewFindings),
  'finding.verdict': keys(review, reviewFindings),
  'external_review.drafted': keys(
    queryKeys.reviews.externalReviews(),
    externalReview,
    externalReviewDrafts,
  ),
  'external_review.posted': keys(
    queryKeys.reviews.externalReviews(),
    externalReview,
    externalReviewFollowUps,
  ),
  'retrospective.completed': keys(queryKeys.learning.retrospectives()),
  'blueprint.published': keys(queryKeys.blueprints.list(), blueprintEffective),
  'agent.installed': keys(queryKeys.blueprints.agents(), blueprintAgent),
  'agent.trusted': keys(queryKeys.blueprints.agents(), blueprintAgent),
  'reference.proposed': keys(blueprintAgentBag, blueprintAgentBagReferences),
  'reference.decided': keys(
    blueprintAgentBag,
    blueprintAgentBagReferences,
    blueprintReferenceHistory,
  ),
  'maintenance.report': keys(queryKeys.knowledge.maintenanceReports()),
  'dream.completed': keys(queryKeys.learning.dreamRuns()),
  'digest.created': keys(learningDigests),
  'claim.checked': keys(queryKeys.knowledge.claims()),
  'sweep.completed': keys(queryKeys.knowledge.sweeps()),
  'outbox.sent': keys(queryKeys.platform.outbox()),
  'approval.issued': keys(queryKeys.platform.approvals(), platformApproval),
  'approval.consumed': keys(queryKeys.platform.approvals(), platformApproval),
  'ecosystem.scanned': keys(queryKeys.platform.ecosystemScans(), platformEcosystemScan),
  'export.created': keys(queryKeys.platform.exports()),
  'proposal.discarded_invalid': knowledgeChangeRefresh,
  'ku.contested': knowledgeUnitRefresh,
  'changeset.staged': knowledgeChangeRefresh,
  'changeset.published': knowledgeChangeRefresh,
  'changeset.reverted': knowledgeChangeRefresh,
  'source.event_recorded': keys(),
  'source.purged': keys(),
  'ecosystem.restored': keys(),
  'dream.stage_checkpointed': keys(),
  'signal.received': keys(),
  'brain.promoted': keys(),
  'project.created': keys(),
  'project.handoff_saved': keys(),
  'unit.classification_raised': knowledgeUnitRefresh,
};

const _eventCoverage: Record<EventType, EventInvalidationRule> = EVENT_INVALIDATIONS;
for (const name of EVENT_TYPES) {
  if (_eventCoverage[name] === undefined) {
    throw new Error(`missing event invalidation: ${name}`);
  }
}

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

function invalidateForEvent(queryClient: QueryClient, envelope: EventEnvelope): void {
  for (const key of EVENT_INVALIDATIONS[envelope.type]) {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

export function useEventStream(after?: string): SseHookState<EventEnvelope> {
  const queryClient = useQueryClient();
  const [events, setEvents] = useState<readonly EventEnvelope[]>([]);
  const [status, setStatus] = useState<SseHookStatus>('connecting');
  const [lastEventId, setLastEventId] = useState<string | undefined>();

  useEffect(() => {
    setEvents([]);
    setStatus('connecting');
    const streamPath =
      after === undefined ? '/events' : `/events?${new URLSearchParams({ after }).toString()}`;
    const subscription = subscribeSse<EventEnvelope>({
      path: streamPath,
      onEvent: (event: SseEvent<EventEnvelope>) => {
        setStatus('open');
        if (event.id !== undefined) {
          setLastEventId(event.id);
        }
        const envelope = event.data;
        setEvents((prev) => [...prev, envelope]);
        if (typeof envelope.type === 'string') {
          invalidateForEvent(queryClient, envelope);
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
  }, [after, queryClient]);

  return { events, status, lastEventId };
}

function useSsePostStream<T>(
  path: string | undefined,
  body: Readonly<Record<string, unknown>> | undefined,
): SseHookState<T> {
  const [events, setEvents] = useState<readonly T[]>([]);
  const [status, setStatus] = useState<SseHookStatus>('connecting');
  const [lastEventId, setLastEventId] = useState<string | undefined>();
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
      onEvent: (event) => {
        setStatus('open');
        if (event.id !== undefined) {
          setLastEventId(event.id);
        }
        setEvents((prev) => [...prev, event.data]);
      },
      onError: () => {
        setStatus('error');
      },
    });
    return () => {
      subscription.close();
      setStatus('closed');
    };
  }, [path, bodyKey]);

  return { events, status, lastEventId };
}

export function useAudit(
  params?: ListAuditQuery,
): UseInfiniteQueryResult<InfiniteData<AuditListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.platform.audit({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<AuditListResponse>('/audit', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: AuditListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useCreateApproval(): UseMutationResult<
  ApprovalResponse,
  ApiError,
  CreateApprovalRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ApprovalResponse>('/approvals', {
        body: variables as unknown as Record<string, unknown>,
        schema: ApprovalResponseSchema,
      });
      return unwrap(result);
    },
  });
}

export function useApproval(id: string | undefined): UseQueryResult<ApprovalResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined ? ['platform', 'approval', 'disabled'] : queryKeys.platform.approval(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ApprovalResponse>(
        apiPath('/approvals/{id}', { id: assertDefined(id, 'id') }),
        { schema: ApprovalResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

// Default chosen: ten seconds matches the console health screen fail-closed expectation before "Server unreachable".
export const HEALTH_REQUEST_TIMEOUT_MS = 10_000;

export type UseHealthOptions = {
  readonly refetchInterval?: number;
};

/** Fetches Ambrosio health checks from GET /health with a fail-closed request timeout. */
export function useHealth(options?: UseHealthOptions): UseQueryResult<HealthResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.platform.health(),
    queryFn: async ({ signal }) => {
      const timeoutSignal = AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS);
      const merged =
        signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
      const result = await client.get<HealthResponse>('/health', {
        schema: HealthResponseSchema,
        signal: merged,
      });
      return unwrap(result);
    },
    refetchInterval: options?.refetchInterval,
    retry: false,
  });
}

export function useToggles(): UseQueryResult<TogglesResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.platform.toggles(),
    queryFn: async () => {
      const result = await client.get<TogglesResponse>('/toggles', {
        schema: TogglesResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useSettings(): UseQueryResult<SettingsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.platform.settings(),
    queryFn: async () => {
      const result = await client.get<SettingsResponse>('/settings', {
        schema: SettingsResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useUpdateSettings(): UseMutationResult<
  SettingsResponse,
  ApiError,
  UpdateSettingsRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.put<SettingsResponse>('/settings', {
        body: variables as unknown as Record<string, unknown>,
        schema: SettingsResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.settings() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.toggles() }),
      ]);
    },
  });
}

export function useModels(): UseQueryResult<ModelsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.platform.models(),
    queryFn: async () => {
      const result = await client.get<ModelsResponse>('/models', {
        schema: ModelsResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useStartBakeoff(): UseMutationResult<
  BakeoffResponse,
  ApiError,
  CreateBakeoffRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<BakeoffResponse>('/models/bakeoffs', {
        body: variables as unknown as Record<string, unknown>,
        schema: BakeoffResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.modelBakeoffs() });
    },
  });
}

export function useCreateOutboxMessage(): UseMutationResult<
  OutboxMessageResponse,
  ApiError,
  CreateOutboxMessageRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<OutboxMessageResponse>('/outbox', {
        body: variables as unknown as Record<string, unknown>,
        schema: OutboxMessageResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.outbox() });
    },
  });
}

export function useOutbox(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<OutboxListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.platform.outbox({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<OutboxListResponse>('/outbox', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: OutboxListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export type ApproveOutboxMessageVariables = { readonly id: string; readonly approvalId: string };

export function useApproveOutboxMessage(): UseMutationResult<
  OutboxMessageResponse,
  ApiError,
  ApproveOutboxMessageVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, approvalId }) => {
      const result = await client.post<OutboxMessageResponse>(
        apiPath('/outbox/{id}/approve', { id }),
        { approvalId, schema: OutboxMessageResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.outbox() });
    },
  });
}

export type SendOutboxMessageVariables = { readonly id: string };

export function useSendOutboxMessage(): UseMutationResult<
  SendOutboxMessageResponse,
  ApiError,
  SendOutboxMessageVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id }) => {
      const result = await client.post<SendOutboxMessageResponse>(
        apiPath('/outbox/{id}/send', { id }),
        { schema: SendOutboxMessageResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.outbox() });
    },
  });
}

export function useAskSqlQuestion(): UseMutationResult<
  SqlQueryResponse,
  ApiError,
  CreateSqlQuestionRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<SqlQueryResponse>('/sql/questions', {
        body: variables as unknown as Record<string, unknown>,
        schema: SqlQueryResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.sqlQuestions() });
    },
  });
}

export function useSqlQuery(id: string | undefined): UseQueryResult<SqlQueryResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['platform', 'sql', 'disabled'] : queryKeys.platform.sql(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<SqlQueryResponse>(
        apiPath('/sql/{id}', { id: assertDefined(id, 'id') }),
        {
          schema: SqlQueryResponseSchema,
        },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type ExecuteSqlQueryVariables = { readonly id: string; readonly approvalId: string };

export function useExecuteSqlQuery(): UseMutationResult<
  SqlResultResponse,
  ApiError,
  ExecuteSqlQueryVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, approvalId }) => {
      const result = await client.post<SqlResultResponse>(apiPath('/sql/{id}/execute', { id }), {
        approvalId,
        schema: SqlResultResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.sql(id) });
    },
  });
}

export function useStartEcosystemScan(): UseMutationResult<
  EcosystemScanResponse,
  ApiError,
  CreateEcosystemScanRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<EcosystemScanResponse>('/ecosystem/scans', {
        body: variables as unknown as Record<string, unknown>,
        schema: EcosystemScanResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.ecosystemScans() });
    },
  });
}

export function useEcosystemScan(
  id: string | undefined,
): UseQueryResult<EcosystemScanResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? ['platform', 'ecosystemScan', 'disabled']
        : queryKeys.platform.ecosystemScan(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<EcosystemScanResponse>(
        apiPath('/ecosystem/scans/{id}', { id: assertDefined(id, 'id') }),
        { schema: EcosystemScanResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useDecideEcosystemItems(): UseMutationResult<
  EcosystemScanResponse,
  ApiError,
  RecordEcosystemDecisionsRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<EcosystemScanResponse>('/ecosystem/decisions', {
        body: variables as unknown as Record<string, unknown>,
        schema: EcosystemScanResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async (data) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.ecosystemScans() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.ecosystemScan(data.id) }),
      ]);
    },
  });
}

export type ApplyEcosystemVariables = ApplyEcosystemRequest;

export function useApplyEcosystem(): UseMutationResult<
  EcosystemApplyResponse,
  ApiError,
  ApplyEcosystemVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<EcosystemApplyResponse>('/ecosystem/apply', {
        body: variables as unknown as Record<string, unknown>,
        approvalId: variables.approvalId,
        schema: EcosystemApplyResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.ecosystemScans() });
    },
  });
}

export function useRestoreEcosystem(): UseMutationResult<
  EcosystemApplyResponse,
  ApiError,
  RestoreEcosystemRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<EcosystemApplyResponse>('/ecosystem/restore', {
        body: variables as unknown as Record<string, unknown>,
        schema: EcosystemApplyResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.ecosystemScans() });
    },
  });
}

export function useCreateExport(): UseMutationResult<
  ExportResponse,
  ApiError,
  CreateExportRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ExportResponse>('/exports', {
        body: variables as unknown as Record<string, unknown>,
        schema: ExportResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.exports() });
    },
  });
}

export function useExports(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<ExportListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.platform.exports({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<ExportListResponse>('/exports', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: ExportListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useImport(): UseMutationResult<ImportResponse, ApiError, CreateImportRequest> {
  const client = useApiClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ImportResponse>('/imports', {
        body: variables as unknown as Record<string, unknown>,
        schema: ImportResponseSchema,
      });
      return unwrap(result);
    },
  });
}

export function useCreateBackup(): UseMutationResult<
  BackupResponse,
  ApiError,
  CreateBackupRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<BackupResponse>('/backups', {
        body: variables as unknown as Record<string, unknown>,
        schema: BackupResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.backups() });
    },
  });
}

export function useBackups(
  params?: PageQuery,
): UseInfiniteQueryResult<InfiniteData<BackupListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery({
    queryKey: queryKeys.platform.backups({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<BackupListResponse>('/backups', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: BackupListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

export function useCreateChat(): UseMutationResult<
  ChatSessionResponse,
  ApiError,
  CreateChatRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ChatSessionResponse>('/chats', {
        body: variables as unknown as Record<string, unknown>,
        schema: ChatSessionResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.platform.chats() });
    },
  });
}

export function useChat(id: string | undefined): UseQueryResult<ChatSessionResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: id === undefined ? ['platform', 'chat', 'disabled'] : queryKeys.platform.chat(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<ChatSessionResponse>(
        apiPath('/chats/{id}', { id: assertDefined(id, 'id') }),
        {
          schema: ChatSessionResponseSchema,
        },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function useChatTurn(
  id: string | undefined,
  request: CreateChatTurnRequest,
): SseHookState<AgentEvent> {
  const queryClient = useQueryClient();
  const path = id === undefined ? undefined : apiPath('/chats/{id}/turns', { id });
  const body = request as unknown as Record<string, unknown>;
  const state = useSsePostStream<AgentEvent>(path, body);

  const lastIndex = state.events.length - 1;
  useEffect(() => {
    if (id !== undefined && lastIndex >= 0) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.platform.chat(id) });
    }
  }, [id, lastIndex, queryClient]);

  return state;
}

// POST /mcp-calls is owned by the MCP server call log; the console records calls server-side only.
