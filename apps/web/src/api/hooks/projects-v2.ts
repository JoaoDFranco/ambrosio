// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for project creation, archive, focus, feature hub, study tasks and spec studio. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  CreateProjectRequest,
  CreateStudyTaskRequest,
  EgmCommand,
  EgmCommandRequest,
  EgmDriftReportResponse,
  EgmJobEvent,
  EgmJobResponse,
  FeatureHubResponse,
  FocusResponse,
  ListStudyTasksQuery,
  ParaProjectShape,
  SetFocusRequest,
  StudyCompileResponse,
  StudyTaskListResponse,
  StudyTaskView,
} from '@ambrosio/schemas';
import {
  EgmDriftReportResponse as EgmDriftReportResponseSchema,
  EgmJobResponse as EgmJobResponseSchema,
  FeatureHubResponse as FeatureHubResponseSchema,
  FocusResponse as FocusResponseSchema,
  ParaProjectSchema,
  StudyCompileResponse as StudyCompileResponseSchema,
  StudyTaskListResponse as StudyTaskListResponseSchema,
  StudyTaskSchema,
} from '@ambrosio/schemas';
import { useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';

import { useEffect, useRef, useState } from 'react';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { subscribeSse } from '../sse';
import {
  asBody,
  assertDefined,
  queryRetry,
  unwrap,
  useApiClient,
  useApiMutation,
  useApiQuery,
} from './shared';

/** Creates a project from a template; the service resolves repository paths. */
export function useCreateProject(): UseMutationResult<
  ParaProjectShape,
  ApiError,
  CreateProjectRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: CreateProjectRequest) => {
      const result = await client.post<ParaProjectShape>('/projects', {
        body: asBody(request),
        schema: ParaProjectSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
    },
  });
}

/** Moves a project to the archive kind; nothing is deleted. */
export function useArchiveProject(): UseMutationResult<ParaProjectShape, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (projectSlug: string) => {
      const result = await client.post<ParaProjectShape>(
        apiPath('/projects/{slug}/archive', { slug: projectSlug }),
        { body: {}, schema: ParaProjectSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
    },
  });
}

/** Reads the feature hub: artifact matrix, changelog, cited summary and package recommendations. */
export function useFeatureHub(
  projectSlug: string | undefined,
): UseQueryResult<FeatureHubResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      projectSlug === undefined
        ? [...queryKeys.projects.all, 'hub', 'disabled']
        : queryKeys.projects.hub(projectSlug),
    enabled: projectSlug !== undefined,
    queryFn: async () => {
      const result = await client.get<FeatureHubResponse>(
        apiPath('/projects/{slug}/hub', { slug: assertDefined(projectSlug, 'projectSlug') }),
        { schema: FeatureHubResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the focused project, the open run count and the work-in-progress warning. */
export function useFocus(): UseQueryResult<FocusResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey: queryKeys.projects.focus(),
    queryFn: async () => {
      const result = await client.get<FocusResponse>('/focus', { schema: FocusResponseSchema });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Sets or clears the focused project. */
export function useSetFocus(): UseMutationResult<FocusResponse, ApiError, SetFocusRequest> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (request: SetFocusRequest) => {
      const result = await client.put<FocusResponse>('/focus', {
        body: asBody(request),
        schema: FocusResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.focus() });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
    },
  });
}

/** Lists the study tasks of a study project. */
export function useStudyTasks(
  projectSlug: string | undefined,
  params?: Omit<ListStudyTasksQuery, 'cursor'>,
): UseQueryResult<StudyTaskListResponse, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiQuery({
    queryKey:
      projectSlug === undefined
        ? [...queryKeys.projects.all, 'studyTasks', 'disabled']
        : queryKeys.projects.studyTasks(projectSlug, { ...params, limit }),
    enabled: projectSlug !== undefined,
    queryFn: async () => {
      const result = await client.get<StudyTaskListResponse>(
        apiPath('/projects/{slug}/study/tasks', {
          slug: assertDefined(projectSlug, 'projectSlug'),
        }),
        { query: { ...params, limit }, schema: StudyTaskListResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type CreateStudyTaskVariables = {
  readonly projectSlug: string;
  readonly request: CreateStudyTaskRequest;
};

/** Adds a study task such as a chapter, lab, question or misconception. */
export function useCreateStudyTask(): UseMutationResult<
  StudyTaskView,
  ApiError,
  CreateStudyTaskVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ projectSlug, request }: CreateStudyTaskVariables) => {
      const result = await client.post<StudyTaskView>(
        apiPath('/projects/{slug}/study/tasks', { slug: projectSlug }),
        { body: asBody(request), schema: StudyTaskSchema },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { projectSlug }) => {
      await queryClient.invalidateQueries({
        queryKey: [...queryKeys.projects.all, 'studyTasks', projectSlug],
      });
    },
  });
}

/** Compiles the same-day study material into knowledge proposals; nothing is accepted automatically. */
export function useCompileStudy(): UseMutationResult<StudyCompileResponse, ApiError, string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (projectSlug: string) => {
      const result = await client.post<StudyCompileResponse>(
        apiPath('/projects/{slug}/study/compile', { slug: projectSlug }),
        { body: {}, schema: StudyCompileResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, projectSlug) => {
      await queryClient.invalidateQueries({
        queryKey: [...queryKeys.projects.all, 'studyTasks', projectSlug],
      });
      await queryClient.invalidateQueries({ queryKey: ['knowledge'] });
    },
  });
}

export type RunEgmCommandVariables = {
  readonly command: EgmCommand;
  readonly request: EgmCommandRequest;
};

/** Starts one spec-studio stage as a background job. */
export function useRunEgmCommand(): UseMutationResult<
  EgmJobResponse,
  ApiError,
  RunEgmCommandVariables
> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async ({ command, request }: RunEgmCommandVariables) => {
      const result = await client.post<EgmJobResponse>(apiPath('/egm/{command}', { command }), {
        body: asBody(request),
        schema: EgmJobResponseSchema,
      });
      return unwrap(result);
    },
  });
}

const EGM_JOB_POLL_MS = 1500;

/** Reads one spec-studio job and stops polling once it reaches a terminal status. */
export function useEgmJob(id: string | undefined): UseQueryResult<EgmJobResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      id === undefined
        ? [...queryKeys.projects.all, 'egmJob', 'disabled']
        : queryKeys.projects.egmJob(id),
    enabled: id !== undefined,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'succeeded' || status === 'failed' ? false : EGM_JOB_POLL_MS;
    },
    queryFn: async () => {
      const result = await client.get<EgmJobResponse>(
        apiPath('/egm/jobs/{id}', { id: assertDefined(id, 'id') }),
        { schema: EgmJobResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Reads the drift report of one locked spec: unimplemented clauses and undocumented scope. */
export function useEgmDriftReport(
  specSha: string | undefined,
): UseQueryResult<EgmDriftReportResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery({
    queryKey:
      specSha === undefined
        ? [...queryKeys.projects.all, 'egmDrift', 'disabled']
        : queryKeys.projects.egmDrift(specSha),
    enabled: specSha !== undefined,
    queryFn: async () => {
      const result = await client.get<EgmDriftReportResponse>('/egm/drift-report', {
        query: { specSha: assertDefined(specSha, 'specSha') },
        schema: EgmDriftReportResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Exports every package carrying a tag, such as `feature:<slug>`. */
export function useExportPackages(): UseMutationResult<unknown, ApiError, string> {
  const client = useApiClient();
  return useApiMutation({
    retry: false,
    mutationFn: async (tag: string) => {
      const result = await client.post<unknown>('/packages/export', { body: { tag } });
      return unwrap(result);
    },
  });
}

/** Collects the events of one spec-studio job, including review findings, until the job is closed. */
export function useEgmJobEvents(
  id: string | undefined,
  onStreamError?: () => void,
): readonly EgmJobEvent[] {
  const [events, setEvents] = useState<readonly EgmJobEvent[]>([]);
  const onErrorRef = useRef(onStreamError);
  onErrorRef.current = onStreamError;
  useEffect(() => {
    setEvents([]);
    if (id === undefined) {
      return undefined;
    }
    const subscription = subscribeSse<EgmJobEvent>({
      path: apiPath('/egm/jobs/{id}/events', { id }),
      onEvent: (event) => {
        setEvents((previous) => [...previous, event.data]);
      },
      onError: () => {
        onErrorRef.current?.();
      },
    });
    return () => {
      subscription.close();
    };
  }, [id]);
  return events;
}
