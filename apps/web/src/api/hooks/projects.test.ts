// SPDX-License-Identifier: Apache-2.0
import { ok } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { WorkspaceSlugProvider } from '../workspace';
import { useProjectBrains, usePutProjectBrains, useUpdateProject } from './projects';

const getMock = vi.fn();
const putMock = vi.fn();
const patchMock = vi.fn();

vi.mock('../client', async () => {
  const actual: typeof clientModule = await vi.importActual('../client');
  return {
    ...actual,
    createApiClient: () =>
      ({
        get: getMock as ApiClient['get'],
        post: vi.fn(),
        put: putMock as ApiClient['put'],
        patch: patchMock as ApiClient['patch'],
        delete: vi.fn(),
      }) satisfies ApiClient,
  };
});

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(
      WorkspaceSlugProvider,
      { slug: 'ws-oss-feature' },
      createElement(QueryClientProvider, { client: queryClient }, children),
    );
}

afterEach(() => {
  getMock.mockReset();
  putMock.mockReset();
  patchMock.mockReset();
});

describe('project brain hooks', () => {
  it('useProjectBrains stays disabled without a project slug', () => {
    const { result } = renderHook(() => useProjectBrains(undefined), {
      wrapper: wrapperFor(new QueryClient()),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });

  it('useProjectBrains reads the project brains route', async () => {
    getMock.mockResolvedValue(ok({ projectSlug: 'demo' }));
    const { result } = renderHook(() => useProjectBrains('demo'), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/projects/demo/brains');
  });

  it('usePutProjectBrains puts the mode and bindings', async () => {
    putMock.mockResolvedValue(ok({ projectSlug: 'demo' }));
    const { result } = renderHook(() => usePutProjectBrains(), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await result.current.mutateAsync({
      projectSlug: 'demo',
      request: { mode: 'personal_only', bindings: [] },
    });
    expect(putMock.mock.calls[0]?.[0]).toBe('/projects/demo/brains');
    expect((putMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      mode: 'personal_only',
      bindings: [],
    });
  });

  it('useUpdateProject patches the project with repository paths only', async () => {
    patchMock.mockResolvedValue(ok({ slug: 'demo' }));
    const { result } = renderHook(() => useUpdateProject(), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await result.current.mutateAsync({
      projectSlug: 'demo',
      request: { repos: [{ repoSlug: 'api', path: '/work/api' }] },
    });
    expect(patchMock.mock.calls[0]?.[0]).toBe('/projects/demo');
    expect((patchMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      repos: [{ repoSlug: 'api', path: '/work/api' }],
    });
  });
});
