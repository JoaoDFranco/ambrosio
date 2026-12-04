// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for changesets, golden questions, evaluation runs, judge labelling and calibration. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  CalibrationResponse,
  Changeset,
  ChangesetListResponse,
  ConfirmGoldenQuestionRequest,
  CreateGoldenQuestionRequest,
  EvalRunView,
  GateChangesetResponse,
  GoldenQuestionListResponse,
  GoldenQuestionView,
  JudgeLabelResponse,
  JudgeMeasurementsResponse,
  JudgeQueueResponse,
  ListChangesetsQuery,
  ListGoldenQuery,
  PageQuery,
  PublishChangesetRequest,
  RecordJudgeLabelRequest,
  StartEvalBaselineRequest,
  StartEvalRunRequest,
} from '@ambrosio/schemas';
import {
  CalibrationResponse as CalibrationResponseSchema,
  ChangesetListResponse as ChangesetListResponseSchema,
  ChangesetSchema,
  EvalRunViewSchema,
  GateChangesetResponse as GateChangesetResponseSchema,
  GoldenQuestionListResponse as GoldenQuestionListResponseSchema,
  GoldenQuestionViewSchema,
  JudgeLabelResponse as JudgeLabelResponseSchema,
  JudgeMeasurementsResponse as JudgeMeasurementsResponseSchema,
  JudgeQueueResponse as JudgeQueueResponseSchema,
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

// Changesets

/** Lists changesets with their gate outcome. */
export function useChangesets(
  params?: ListChangesetsQuery,
): UseQueryResult<ChangesetListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.truth.changesets({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<ChangesetListResponse>('/changesets', {
        query: { ...params, limit },
        schema: ChangesetListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Runs the evaluation gate for a staged changeset. */
export function useGateChangeset(): UseMutationResult<GateChangesetResponse, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.post<GateChangesetResponse>(
        apiPath('/changesets/{id}/gate', { id }),
        { body: {}, schema: GateChangesetResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.truth.all });
    },
  });
}

export type PublishChangesetInput = {
  readonly id: string;
  readonly request: PublishChangesetRequest;
};

/** Publishes a changeset; a quality override carries a reason and the approval id as the approval option. */
export function usePublishChangeset(): UseMutationResult<
  Changeset,
  ApiError,
  PublishChangesetInput
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, request }: PublishChangesetInput) => {
      const result = await client.post<Changeset>(apiPath('/changesets/{id}/publish', { id }), {
        body: asBody(request),
        ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
        schema: ChangesetSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.truth.all });
    },
  });
}

/** Reverts a published changeset by staging a new, non-destructive revert changeset. */
export function useRevertChangeset(): UseMutationResult<Changeset, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await client.post<Changeset>(apiPath('/changesets/{id}/revert', { id }), {
        body: {},
        schema: ChangesetSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.truth.all });
    },
  });
}

// Golden questions

/** Lists golden questions; canaries are never part of the view. */
export function useGoldenQuestions(
  params?: ListGoldenQuery,
): UseQueryResult<GoldenQuestionListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.eval.golden({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<GoldenQuestionListResponse>('/eval/golden', {
        query: { ...params, limit },
        schema: GoldenQuestionListResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Drafts a golden question from locators and span hashes. */
export function useCreateGoldenQuestion(): UseMutationResult<
  GoldenQuestionView,
  ApiError,
  CreateGoldenQuestionRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: CreateGoldenQuestionRequest) => {
      const result = await client.post<GoldenQuestionView>('/eval/golden', {
        body: asBody(request),
        schema: GoldenQuestionViewSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: [...queryKeys.eval.all, 'golden'] });
    },
  });
}

export type ConfirmGoldenQuestionInput = {
  readonly id: string;
  readonly request: ConfirmGoldenQuestionRequest;
};

/** Confirms a drafted golden question; a changed question answers 409. */
export function useConfirmGoldenQuestion(): UseMutationResult<
  GoldenQuestionView,
  ApiError,
  ConfirmGoldenQuestionInput
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ id, request }: ConfirmGoldenQuestionInput) => {
      const result = await client.post<GoldenQuestionView>(
        apiPath('/eval/golden/{id}/confirm', { id }),
        { body: asBody(request), schema: GoldenQuestionViewSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: [...queryKeys.eval.all, 'golden'] });
    },
  });
}

// Evaluation runs

/** Starts the baseline evaluation run. */
export function useStartEvalBaseline(): UseMutationResult<
  EvalRunView,
  ApiError,
  StartEvalBaselineRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: StartEvalBaselineRequest) => {
      const result = await client.post<EvalRunView>('/eval/baseline', {
        body: asBody(request),
        schema: EvalRunViewSchema,
      });
      return unwrap(result);
    },
    onSuccess: (run) => {
      queryClient.setQueryData(queryKeys.eval.run(run.id), run);
    },
  });
}

/** Starts an evaluation run of a chosen kind. */
export function useStartEvalRun(): UseMutationResult<EvalRunView, ApiError, StartEvalRunRequest> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: StartEvalRunRequest) => {
      const result = await client.post<EvalRunView>('/eval/runs', {
        body: asBody(request),
        schema: EvalRunViewSchema,
      });
      return unwrap(result);
    },
    onSuccess: (run) => {
      queryClient.setQueryData(queryKeys.eval.run(run.id), run);
    },
  });
}

/** Reads one evaluation run, refreshing every few seconds while it is queued or running. */
export function useEvalRun(id: string | undefined): UseQueryResult<EvalRunView, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined ? [...queryKeys.eval.all, 'run', 'disabled'] : queryKeys.eval.run(id),
    enabled: id !== undefined,
    queryFn: async () => {
      const result = await client.get<EvalRunView>(
        apiPath('/eval/runs/{id}', { id: assertDefined(id, 'id') }),
        { schema: EvalRunViewSchema },
      );
      return unwrap(result);
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'queued' || status === 'running' ? 3000 : false;
    },
    retry: queryRetry,
  });
}

// Judges and calibration

/** Reads the blinded labelling queue; items carry no judge verdict. */
export function useJudgeQueue(params?: PageQuery): UseQueryResult<JudgeQueueResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey: queryKeys.eval.judgeQueue({ ...params, limit }),
    queryFn: async () => {
      const result = await client.get<JudgeQueueResponse>('/judges/queue', {
        query: { ...params, limit },
        schema: JudgeQueueResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Records one support label for a queue item. */
export function useRecordJudgeLabel(): UseMutationResult<
  JudgeLabelResponse,
  ApiError,
  RecordJudgeLabelRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: RecordJudgeLabelRequest) => {
      const result = await client.post<JudgeLabelResponse>('/judges/labels', {
        body: asBody(request),
        schema: JudgeLabelResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.eval.judgeQueue() });
      await queryClient.invalidateQueries({ queryKey: queryKeys.eval.judgeMeasurements() });
    },
  });
}

/** Reads labelled counts and agreement per judge flavour. */
export function useJudgeMeasurements(): UseQueryResult<JudgeMeasurementsResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.eval.judgeMeasurements(),
    queryFn: async () => {
      const result = await client.get<JudgeMeasurementsResponse>('/judges/measurements', {
        schema: JudgeMeasurementsResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads Brier scores and reliability bins per judge flavour. */
export function useCalibration(): UseQueryResult<CalibrationResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.eval.calibration(),
    queryFn: async () => {
      const result = await client.get<CalibrationResponse>('/calibration', {
        schema: CalibrationResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}
