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
  useHarnesses,
  useLocalModels,
  useProbeLocalRuntime,
  usePreviewRouting,
  usePutSelfImprovementMatrix,
  useRoutingPolicy,
  useSelfImprovementMatrix,
} from './admin';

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
  postMock.mockReset();
  putMock.mockReset();
});

describe('admin hooks', () => {
  it('useLocalModels reads the local catalogue route with the hardware tier filter', async () => {
    getMock.mockResolvedValue(ok({ items: [] }));
    const { result } = renderHook(() => useLocalModels({ hardwareTier: 'gb_8_12' }), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/models/local');
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions;
    expect(options.query).toEqual({ hardwareTier: 'gb_8_12' });
  });

  it('useProbeLocalRuntime posts the runtime, host and port', async () => {
    postMock.mockResolvedValue(ok({ reachable: true }));
    const { result } = renderHook(() => useProbeLocalRuntime(), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await result.current.mutateAsync({ runtime: 'ollama', host: '127.0.0.1', port: 11434 });
    expect(postMock.mock.calls[0]?.[0]).toBe('/models/local/probe');
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions;
    expect(options.body).toEqual({ runtime: 'ollama', host: '127.0.0.1', port: 11434 });
  });

  it('useHarnesses reads the harness discovery route', async () => {
    getMock.mockResolvedValue(ok({ items: [] }));
    const { result } = renderHook(() => useHarnesses(), { wrapper: wrapperFor(new QueryClient()) });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/harnesses');
  });

  it('useRoutingPolicy reads the routing policy route', async () => {
    getMock.mockResolvedValue(ok({ airgapped: false, sidecar: false, rules: [] }));
    const { result } = renderHook(() => useRoutingPolicy(), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/routing/policy');
  });

  it('useSelfImprovementMatrix reads and usePutSelfImprovementMatrix replaces the matrix', async () => {
    const matrix = {
      suggestSkills: true,
      suggestSensors: false,
      suggestShellAliases: false,
      suggestHooks: false,
      autoRunTier3Harbor: false,
    };
    getMock.mockResolvedValue(ok(matrix));
    putMock.mockResolvedValue(ok(matrix));
    const queryClient = new QueryClient();
    const read = renderHook(() => useSelfImprovementMatrix(), {
      wrapper: wrapperFor(queryClient),
    });
    await waitFor(() => {
      expect(read.result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/self-improvement/matrix');

    const write = renderHook(() => usePutSelfImprovementMatrix(), {
      wrapper: wrapperFor(queryClient),
    });
    await write.result.current.mutateAsync(matrix);
    expect(putMock.mock.calls[0]?.[0]).toBe('/self-improvement/matrix');
    expect((putMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual(matrix);
  });

  it('usePreviewRouting posts the capability to the routing preview route', async () => {
    postMock.mockResolvedValue(ok({ capability: 'review' }));
    const { result } = renderHook(() => usePreviewRouting(), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await result.current.mutateAsync({ capability: 'review' });
    expect(postMock.mock.calls[0]?.[0]).toBe('/routing/preview');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      capability: 'review',
    });
  });
});
