// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for federation, admission, transfer books, collaboration rooms and signals. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  AcquireLeaseRequest,
  AddCollabMemberRequest,
  AdmissionDecisionListResponse,
  BrainMount,
  BrainMountListResponse,
  BrainSyncResponse,
  CollabAclResponse,
  CollabAuditResponse,
  CollabMember,
  CollabMemberListResponse,
  CollabRoom,
  CreateBrainMountRequest,
  CreateTransferBookRequest,
  IgnoreSignalRequest,
  IgnoreSignalResponse,
  InjectTransferBookRequest,
  InjectTransferBookResponse,
  IntentLeaseShape,
  ListAdmissionDecisionsQuery,
  ListOutboxQuery,
  ListSignalsQuery,
  PageQuery,
  ProceedSignalRequest,
  ProceedSignalResponse,
  PromoteBrainRequest,
  PromoteBrainResponse,
  PutCollabAclRequest,
  PutSignalRulesRequest,
  SignalListResponse,
  SignalRulesResponse,
  TeamOutboxItem,
  TeamOutboxListResponse,
  TransferBook,
  TransferVerifyResponse,
} from '@ambrosio/schemas';
import {
  AdmissionDecisionListResponse as AdmissionDecisionListResponseSchema,
  BrainMountListResponse as BrainMountListResponseSchema,
  BrainMountSchema,
  BrainSyncResponse as BrainSyncResponseSchema,
  CollabAclResponse as CollabAclResponseSchema,
  CollabAuditResponse as CollabAuditResponseSchema,
  CollabMemberListResponse as CollabMemberListResponseSchema,
  CollabMemberSchema,
  CollabRoomSchema,
  IgnoreSignalResponse as IgnoreSignalResponseSchema,
  InjectTransferBookResponse as InjectTransferBookResponseSchema,
  IntentLeaseSchema,
  PromoteBrainResponse as PromoteBrainResponseSchema,
  ProceedSignalResponse as ProceedSignalResponseSchema,
  SignalListResponse as SignalListResponseSchema,
  SignalRulesResponse as SignalRulesResponseSchema,
  TeamOutboxItemSchema,
  TeamOutboxListResponse as TeamOutboxListResponseSchema,
  TransferBookSchema,
  TransferVerifyResponse as TransferVerifyResponseSchema,
} from '@ambrosio/schemas';
import { useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { queryKeys } from '../query-keys';
import {
  asBody,
  assertDefined,
  queryRetry,
  unwrap,
  useApiClient,
  useApiMutation,
  useApiQuery,
} from './shared';

// Federation

/** Lists the brains mounted into this workspace with their sync state. */
export function useBrainMounts(
  params?: PageQuery,
): UseQueryResult<BrainMountListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.federation.mounts({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<BrainMountListResponse>('/brain/mounts', {
        query: { ...params, limit },
        schema: BrainMountListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Mounts a brain; the signing key stays in the keychain and is never sent. */
export function useCreateBrainMount(): UseMutationResult<
  BrainMount,
  ApiError,
  CreateBrainMountRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: CreateBrainMountRequest) => {
      const result = await client.post<BrainMount>('/brain/mounts', {
        body: asBody(request),
        schema: BrainMountSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.mounts() });
    },
  });
}

/** Removes a brain mount. */
export function useDeleteBrainMount(): UseMutationResult<unknown, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.delete<unknown>(apiPath('/brain/mounts/{id}', { id }));
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.mounts() });
    },
  });
}

/** Schedules or runs a pull from one mounted brain. */
export function useSyncBrainMount(): UseMutationResult<BrainSyncResponse, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.post<BrainSyncResponse>(
        apiPath('/brain/mounts/{id}/sync', { id }),
        { body: {}, schema: BrainSyncResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.mounts() });
    },
  });
}

/** Lists the promotion outbox. */
export function useBrainOutbox(
  params?: ListOutboxQuery,
): UseQueryResult<TeamOutboxListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.federation.outbox({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<TeamOutboxListResponse>('/brain/outbox', {
        query: { ...params, limit },
        schema: TeamOutboxListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Promotes outbox items into a target brain; the request carries the approval id and payload hash. */
export function usePromoteBrain(): UseMutationResult<
  PromoteBrainResponse,
  ApiError,
  PromoteBrainRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: PromoteBrainRequest) => {
      const result = await client.post<PromoteBrainResponse>('/brain/promote', {
        body: asBody(request),
        ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
        schema: PromoteBrainResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.all });
    },
  });
}

// Admission and team outbox

/** Lists admission audit rows: candidate hash, categorical verdicts and numeric scores only. */
export function useAdmissionDecisions(
  params?: ListAdmissionDecisionsQuery,
): UseQueryResult<AdmissionDecisionListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.federation.admissionDecisions({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<AdmissionDecisionListResponse>('/admission/decisions', {
        query: { ...params, limit },
        schema: AdmissionDecisionListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Lists staged team outbox items. */
export function useTeamOutbox(
  params?: ListOutboxQuery,
): UseQueryResult<TeamOutboxListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.federation.teamOutbox({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<TeamOutboxListResponse>('/team-outbox', {
        query: { ...params, limit },
        schema: TeamOutboxListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Withdraws a staged team outbox item before it is promoted. */
export function useWithdrawTeamOutboxItem(): UseMutationResult<TeamOutboxItem, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.post<TeamOutboxItem>(
        apiPath('/team-outbox/{id}/withdraw', { id }),
        { body: {}, schema: TeamOutboxItemSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.all });
    },
  });
}

// Transfer books

/** Compiles a transfer book from a source brain for a personal or team target. */
export function useCreateTransferBook(): UseMutationResult<
  TransferBook,
  ApiError,
  CreateTransferBookRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: CreateTransferBookRequest) => {
      const result = await client.post<TransferBook>('/transfer-books', {
        body: asBody(request),
        schema: TransferBookSchema,
      });
      return unwrap(result);
    },
  });
}

/** Reads one transfer book. */
export function useTransferBook(id: string | undefined): UseQueryResult<TransferBook, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.federation.all, 'transferBook', 'disabled']
        : queryKeys.federation.transferBook(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<TransferBook>(
        apiPath('/transfer-books/{id}', { id: assertDefined(id, 'id') }),
        { schema: TransferBookSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Verifies that every paragraph of a transfer book is cited and within the classification ceiling. */
export function useVerifyTransferBook(): UseMutationResult<
  TransferVerifyResponse,
  ApiError,
  string
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.post<TransferVerifyResponse>(
        apiPath('/transfer-books/{id}/verify', { id }),
        { body: {}, schema: TransferVerifyResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, id) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.transferBook(id) });
    },
  });
}

export type InjectTransferBookVariables = {
  readonly id: string;
  readonly request: InjectTransferBookRequest;
};

/** Creates the reviewed changeset for a transfer book; a changed book answers 409 and needs re-review. */
export function useInjectTransferBook(): UseMutationResult<
  InjectTransferBookResponse,
  ApiError,
  InjectTransferBookVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, request }: InjectTransferBookVariables) => {
      const result = await client.post<InjectTransferBookResponse>(
        apiPath('/transfer-books/{id}/inject', { id }),
        {
          body: asBody(request),
          ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
          schema: InjectTransferBookResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { id }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.federation.transferBook(id) });
    },
  });
}

// Collaboration rooms

/** Reads one collaboration room. */
export function useCollabRoom(id: string | undefined): UseQueryResult<CollabRoom, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined ? [...queryKeys.collab.all, 'room', 'disabled'] : queryKeys.collab.room(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<CollabRoom>(
        apiPath('/collab/rooms/{id}', { id: assertDefined(id, 'id') }),
        { schema: CollabRoomSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Lists room members and their roles. */
export function useCollabMembers(
  id: string | undefined,
  params?: PageQuery,
): UseQueryResult<CollabMemberListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.collab.all, 'members', 'disabled']
        : queryKeys.collab.members(id, { ...params, limit }),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<CollabMemberListResponse>(
        apiPath('/collab/rooms/{id}/members', { id: assertDefined(id, 'id') }),
        { query: { ...params, limit }, schema: CollabMemberListResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type AddCollabMemberVariables = {
  readonly roomId: string;
  readonly request: AddCollabMemberRequest;
};

/** Adds a member with a role to a room. */
export function useAddCollabMember(): UseMutationResult<
  CollabMember,
  ApiError,
  AddCollabMemberVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ roomId, request }: AddCollabMemberVariables) => {
      const result = await client.post<CollabMember>(
        apiPath('/collab/rooms/{id}/members', { id: roomId }),
        { body: asBody(request), schema: CollabMemberSchema },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { roomId }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.collab.members(roomId) });
    },
  });
}

export type PutCollabAclVariables = {
  readonly roomId: string;
  readonly request: PutCollabAclRequest;
};

/** Replaces the room ACL; the request carries the approval id and the rule set hash. */
export function usePutCollabAcl(): UseMutationResult<
  CollabAclResponse,
  ApiError,
  PutCollabAclVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ roomId, request }: PutCollabAclVariables) => {
      const result = await client.put<CollabAclResponse>(
        apiPath('/collab/rooms/{id}/acl', { id: roomId }),
        {
          body: asBody(request),
          ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
          schema: CollabAclResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { roomId }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.collab.audit(roomId) });
    },
  });
}

export type AcquireCollabLeaseVariables = {
  readonly roomId: string;
  readonly request: AcquireLeaseRequest;
};

/** Acquires an intent lease on files, symbols or tables of a shared artefact. */
export function useAcquireCollabLease(): UseMutationResult<
  IntentLeaseShape,
  ApiError,
  AcquireCollabLeaseVariables
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ roomId, request }: AcquireCollabLeaseVariables) => {
      const result = await client.post<IntentLeaseShape>(
        apiPath('/collab/rooms/{id}/leases', { id: roomId }),
        { body: asBody(request), schema: IntentLeaseSchema },
      );
      return unwrap(result);
    },
  });
}

/** Releases an intent lease. */
export function useReleaseCollabLease(): UseMutationResult<unknown, ApiError, string> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (leaseId: string) => {
      const result = await client.delete<unknown>(apiPath('/collab/leases/{id}', { id: leaseId }));
      return unwrap(result);
    },
  });
}

/** Reads the hash-chained audit ledger; the server recomputes the chain on every read. */
export function useCollabAudit(
  id: string | undefined,
  params?: PageQuery,
): UseQueryResult<CollabAuditResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.collab.all, 'audit', 'disabled']
        : queryKeys.collab.audit(id, { ...params, limit }),
    enabled: id !== undefined,
    staleTime: 0,
    queryFn: async () => {
      const result = await client.get<CollabAuditResponse>(
        apiPath('/collab/rooms/{id}/audit', { id: assertDefined(id, 'id') }),
        { query: { ...params, limit }, schema: CollabAuditResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

// Signals

/** Lists signal action cards. */
export function useSignals(
  params?: ListSignalsQuery,
): UseQueryResult<SignalListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.signals.list({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<SignalListResponse>('/signals', {
        query: { ...params, limit },
        schema: SignalListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the signal workflow rules. */
export function useSignalRules(): UseQueryResult<SignalRulesResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.signals.rules(),
    queryFn: async () => {
      const result = await client.get<SignalRulesResponse>('/signals/rules', {
        schema: SignalRulesResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Replaces the signal workflow rules. */
export function usePutSignalRules(): UseMutationResult<
  SignalRulesResponse,
  ApiError,
  PutSignalRulesRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: PutSignalRulesRequest) => {
      const result = await client.put<SignalRulesResponse>('/signals/rules', {
        body: asBody(request),
        schema: SignalRulesResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.signals.rules() });
    },
  });
}

export type ProceedSignalVariables = { readonly id: string } & ProceedSignalRequest;

/** Starts the chosen workflow for a signal; it never writes outside the workflow's own approvals. */
export function useProceedSignal(): UseMutationResult<
  ProceedSignalResponse,
  ApiError,
  ProceedSignalVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, ...request }: ProceedSignalVariables) => {
      const result = await client.post<ProceedSignalResponse>(
        apiPath('/signals/{id}/proceed', { id }),
        { body: asBody(request), schema: ProceedSignalResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.signals.all });
    },
  });
}

export type IgnoreSignalVariables = { readonly id: string } & IgnoreSignalRequest;

/** Ignores a signal once, or mutes similar signals for 24 hours, 7 days or always. */
export function useIgnoreSignal(): UseMutationResult<
  IgnoreSignalResponse,
  ApiError,
  IgnoreSignalVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, ...request }: IgnoreSignalVariables) => {
      const result = await client.post<IgnoreSignalResponse>(
        apiPath('/signals/{id}/ignore', { id }),
        { body: asBody(request), schema: IgnoreSignalResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.signals.all });
    },
  });
}
