// SPDX-License-Identifier: Apache-2.0
import { ok } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { WorkspaceSlugProvider } from '../workspace';
import {
  useArchiveProject,
  useCompileStudy,
  useCreateProject,
  useEgmDriftReport,
  useEgmJobEvents,
  useExportPackages,
  useFeatureHub,
  useFocus,
  useRunEgmCommand,
  useSetFocus,
  useStudyTasks,
} from './projects-v2';

const subscribeMock = vi.hoisted(() => vi.fn());

vi.mock('../sse', () => ({ subscribeSse: subscribeMock }));

const getMock = vi.fn();
const postMock = vi.fn();
const putMock = vi.fn();

vi.mock('../client', async () => {
  const actual: typeof clientModule = await vi.importActual('../client');
  return {
    ...actual,
    createApiClient: () =>
      ({
        get: getMock as ApiClient['get'],
        post: postMock as ApiClient['post'],
        put: putMock as ApiClient['put'],
        patch: vi.fn(),
        delete: vi.fn(),
      }) satisfies ApiClient,
  };
});

function wrapper({ children }: { children: ReactNode }) {
  return createElement(
    WorkspaceSlugProvider,
    { slug: 'ws-oss-feature' },
    createElement(QueryClientProvider, { client: new QueryClient() }, children),
  );
}

afterEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  putMock.mockReset();
});

describe('project v2 hooks', () => {
  it('useFeatureHub stays idle without a slug and reads the hub route with one', async () => {
    const idle = renderHook(() => useFeatureHub(undefined), { wrapper });
    expect(idle.result.current.fetchStatus).toBe('idle');
    getMock.mockResolvedValue(ok({ projectId: 'p1' }));
    const { result } = renderHook(() => useFeatureHub('demo'), { wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/projects/demo/hub');
  });

  it('useCreateProject posts the template request', async () => {
    postMock.mockResolvedValue(ok({ slug: 'demo' }));
    const { result } = renderHook(() => useCreateProject(), { wrapper });
    await result.current.mutateAsync({ slug: 'demo', title: 'Demo', template: 'study' });
    expect(postMock.mock.calls[0]?.[0]).toBe('/projects');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      slug: 'demo',
      title: 'Demo',
      template: 'study',
    });
  });

  it('useArchiveProject posts to the archive route with an empty body', async () => {
    postMock.mockResolvedValue(ok({ slug: 'demo' }));
    const { result } = renderHook(() => useArchiveProject(), { wrapper });
    await result.current.mutateAsync('demo');
    expect(postMock.mock.calls[0]?.[0]).toBe('/projects/demo/archive');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({});
  });

  it('useFocus reads and useSetFocus puts the focus route', async () => {
    getMock.mockResolvedValue(ok({ projectSlug: null, openRuns: 0, wipWarning: false }));
    putMock.mockResolvedValue(ok({ projectSlug: 'demo', openRuns: 1, wipWarning: false }));
    const query = renderHook(() => useFocus(), { wrapper });
    await waitFor(() => {
      expect(query.result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/focus');
    const mutation = renderHook(() => useSetFocus(), { wrapper });
    await mutation.result.current.mutateAsync({ projectSlug: 'demo' });
    expect(putMock.mock.calls[0]?.[0]).toBe('/focus');
    expect((putMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      projectSlug: 'demo',
    });
  });

  it('useStudyTasks lists tasks of the project and useCompileStudy posts the compile route', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    postMock.mockResolvedValue(ok({ submitted: 2, demotedToQuestion: 1 }));
    const tasks = renderHook(() => useStudyTasks('demo', { status: 'open' }), { wrapper });
    await waitFor(() => {
      expect(tasks.result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/projects/demo/study/tasks');
    const compile = renderHook(() => useCompileStudy(), { wrapper });
    await compile.result.current.mutateAsync('demo');
    expect(postMock.mock.calls[0]?.[0]).toBe('/projects/demo/study/compile');
  });

  it('useRunEgmCommand posts to the command path', async () => {
    postMock.mockResolvedValue(ok({ id: 'j1' }));
    const { result } = renderHook(() => useRunEgmCommand(), { wrapper });
    await result.current.mutateAsync({
      command: 'draft',
      request: { sessionId: '018f1234-5678-7890-abcd-ef1234567890' },
    });
    expect(postMock.mock.calls[0]?.[0]).toBe('/egm/draft');
  });

  it('useEgmDriftReport sends the spec hash as a query parameter', async () => {
    getMock.mockResolvedValue(ok({ specSha256: 'a'.repeat(64), entries: [] }));
    const { result } = renderHook(() => useEgmDriftReport('a'.repeat(64)), { wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/egm/drift-report');
    expect((getMock.mock.calls[0]?.[1] as ApiRequestOptions).query).toEqual({
      specSha: 'a'.repeat(64),
    });
  });

  it('useExportPackages posts the feature tag', async () => {
    postMock.mockResolvedValue(ok(undefined));
    const { result } = renderHook(() => useExportPackages(), { wrapper });
    await result.current.mutateAsync('feature:demo');
    expect(postMock.mock.calls[0]?.[0]).toBe('/packages/export');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      tag: 'feature:demo',
    });
  });

  it('useEgmJobEvents subscribes to the job stream, collects events and closes on unmount', () => {
    const close = vi.fn();
    subscribeMock.mockImplementation(
      (options: { path: string; onEvent: (event: { data: unknown }) => void }) => {
        options.onEvent({ data: { type: 'finding', jobId: 'j1', detail: 'x' } });
        return { close };
      },
    );
    const { result, unmount } = renderHook(() => useEgmJobEvents('j1'), { wrapper });
    expect(subscribeMock.mock.calls[0]?.[0]).toMatchObject({ path: '/egm/jobs/j1/events' });
    expect(result.current).toEqual([{ type: 'finding', jobId: 'j1', detail: 'x' }]);
    unmount();
    expect(close).toHaveBeenCalled();
  });
});
