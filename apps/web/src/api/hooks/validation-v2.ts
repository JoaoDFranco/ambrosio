// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the verification cockpit, the agent debate and the code hover explainer. */

import type {
  CockpitModeValue,
  CockpitSessionResponse,
  CockpitVerdictRequest,
  CockpitVerdictResponse,
  DebateResponse,
  HoverCodeExplainerPayload,
  HoverExplainRequest,
  HoverFollowUpRequest,
  HoverFollowUpResponse,
  LockHoverPreferenceRequest,
  LockHoverPreferenceResponse,
  RefereeDebateRequest,
  StartDebateRequest,
} from '@ambrosio/schemas';
import {
  CockpitSessionResponse as CockpitSessionResponseSchema,
  CockpitVerdictResponse as CockpitVerdictResponseSchema,
  DebateResponse as DebateResponseSchema,
  HoverCodeExplainerPayloadSchema,
  HoverFollowUpResponse as HoverFollowUpResponseSchema,
  LockHoverPreferenceResponse as LockHoverPreferenceResponseSchema,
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

// Verification cockpit

/** Reads the claims of one cockpit session together with the revision, payload hash and ground-truth SHA. */
export function useCockpitSession(
  id: string | undefined,
  mode: CockpitModeValue,
): UseQueryResult<CockpitSessionResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.validation.all, 'cockpitSession', 'disabled']
        : queryKeys.validation.cockpitSession(id, mode),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<CockpitSessionResponse>(
        apiPath('/cockpit/sessions/{id}', { id: assertDefined(id, 'id') }),
        { query: { mode }, schema: CockpitSessionResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Records one verdict; the request is bound to the ground-truth SHA and a changed SHA answers 409. */
export function useCockpitVerdict(): UseMutationResult<
  CockpitVerdictResponse,
  ApiError,
  CockpitVerdictRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: CockpitVerdictRequest) => {
      const result = await client.post<CockpitVerdictResponse>('/cockpit/verdict', {
        body: asBody(request),
        schema: CockpitVerdictResponseSchema,
      });
      return unwrap(result);
    },
  });
}

// Debate

/** Starts a debate between an author family and a refuter of a different family. */
export function useStartDebate(): UseMutationResult<DebateResponse, ApiError, StartDebateRequest> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: StartDebateRequest) => {
      const result = await client.post<DebateResponse>('/debate/start', {
        body: asBody(request),
        schema: DebateResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: (debate) => {
      queryClient.setQueryData(queryKeys.validation.debate(debate.id), debate);
    },
  });
}

/** Reads one debate with its turns and critiques. */
export function useDebate(id: string | undefined): UseQueryResult<DebateResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.validation.all, 'debate', 'disabled']
        : queryKeys.validation.debate(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<DebateResponse>(
        apiPath('/debate/{id}', { id: assertDefined(id, 'id') }),
        { schema: DebateResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type RefereeDebateInput = {
  readonly id: string;
  readonly request: RefereeDebateRequest;
};

/** Records the human referee decision on one critique. */
export function useRefereeDebate(): UseMutationResult<
  DebateResponse,
  ApiError,
  RefereeDebateInput
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, request }: RefereeDebateInput) => {
      const result = await client.post<DebateResponse>(apiPath('/debate/{id}/referee', { id }), {
        body: asBody(request),
        schema: DebateResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: (debate) => {
      queryClient.setQueryData(queryKeys.validation.debate(debate.id), debate);
    },
  });
}

// Code hover

/**
 * Reads the precomputed explainer for one code range. The result never goes stale, so hovering a
 * range that was already read is answered from the cache without another request.
 */
export function useHoverExplain(
  request: HoverExplainRequest | undefined,
): UseQueryResult<HoverCodeExplainerPayload, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      request === undefined
        ? [...queryKeys.validation.all, 'hover', 'disabled']
        : queryKeys.validation.hover(
            request.repoSlug,
            request.filePath,
            request.blobSha,
            request.astNodeRange.startByte,
            request.astNodeRange.endByte,
          ),
    enabled: request !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const result = await client.post<HoverCodeExplainerPayload>('/code/hover-explain', {
        body: asBody(assertDefined(request, 'request')),
        schema: HoverCodeExplainerPayloadSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Asks an explicit follow-up question about a hover card; only ever called from a click. */
export function useHoverFollowUp(): UseMutationResult<
  HoverFollowUpResponse,
  ApiError,
  HoverFollowUpRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: HoverFollowUpRequest) => {
      const result = await client.post<HoverFollowUpResponse>('/code/hover-explain/follow-up', {
        body: asBody(request),
        schema: HoverFollowUpResponseSchema,
      });
      return unwrap(result);
    },
  });
}

/** Locks the explanation as a personal preference; the server stages a proposal for review. */
export function useLockHoverPreference(): UseMutationResult<
  LockHoverPreferenceResponse,
  ApiError,
  LockHoverPreferenceRequest
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: LockHoverPreferenceRequest) => {
      const result = await client.post<LockHoverPreferenceResponse>(
        '/code/hover-explain/lock-preference',
        { body: asBody(request), schema: LockHoverPreferenceResponseSchema },
      );
      return unwrap(result);
    },
  });
}
