// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ok } from '@ambrosio/kernel';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { queryKeys } from '../query-keys';
import {
  useAgent,
  useAgents,
  useDecideReference,
  usePackageBagDecision,
  usePinAgent,
  useProposeAgent,
  useReferenceHistory,
  useTrustAgent,
} from './blueprints';
import { WorkspaceSlugProvider } from '../workspace';

function createWrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(
      WorkspaceSlugProvider,
      { slug: 'ws-oss-feature' },
      createElement(QueryClientProvider, { client: queryClient }, children),
    );
}

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock('../client', async () => {
  const actual: typeof clientModule = await vi.importActual('../client');
  return {
    ...actual,
    createApiClient: () =>
      ({
        get: getMock as ApiClient['get'],
        post: postMock as ApiClient['post'],
        put: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      }) satisfies ApiClient,
  };
});

afterEach(() => {
  postMock.mockReset();
  getMock.mockReset();
});

describe('useTrustAgent', () => {
  it('passes approvalId through to the trust route', async () => {
    const approvalId = '44444444-4444-4444-8444-444444444444';
    postMock.mockResolvedValue(
      ok({
        manifest: {
          key: 'demo/agent',
          version: '1.0.0',
          description: 'test',
          permissions: { files: [], network: [] },
        },
        trust: 'trusted',
        pinned: false,
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useTrustAgent(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({
      key: 'demo/agent',
      approvalId,
      version: '1.0.0',
    });

    expect(postMock).toHaveBeenCalledWith(
      '/agents/demo%2Fagent/trust',
      expect.objectContaining({ approvalId }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agent('demo/agent'),
    });
  });
});

describe('useProposeAgent', () => {
  it('passes approvalId unchanged and invalidates the agent and catalogues', async () => {
    const approvalId = '55555555-5555-4555-8555-555555555555';
    postMock.mockResolvedValue(ok({ id: 'proposal-1' }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useProposeAgent(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ key: 'demo/agent', approvalId, rationale: 'Useful' });

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/agents/demo%2Fagent/propose');
    expect(options.approvalId).toBe(approvalId);
    expect(options.body).toEqual({ rationale: 'Useful' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.blueprints.agents() });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agent('demo/agent'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.blueprints.catalogues() });
  });
});

describe('usePinAgent', () => {
  it('invalidates the agents list and that agent detail', async () => {
    postMock.mockResolvedValue(ok({ trust: 'trusted', pinned: true }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePinAgent(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ key: 'demo/agent', version: '1.0.0' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.blueprints.agents() });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agent('demo/agent'),
    });
  });
});

describe('useDecideReference', () => {
  const referenceId = '66666666-6666-4666-8666-666666666666';

  it('sends only the decision fields to the server', async () => {
    postMock.mockResolvedValue(ok({ id: referenceId }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useDecideReference(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({
      id: referenceId,
      agentKey: 'demo/agent',
      decision: 'reject',
      reason: 'Outdated',
    });

    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe(`/references/${referenceId}/decision`);
    expect(options.body).toEqual({ decision: 'reject', reason: 'Outdated' });
  });

  it('invalidates the agent bag and the reference history', async () => {
    postMock.mockResolvedValue(ok({ id: referenceId }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useDecideReference(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({
      id: referenceId,
      agentKey: 'demo/agent',
      decision: 'accept',
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agentBag('demo/agent'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.referenceHistory(referenceId),
    });
  });
});

describe('useReferenceHistory', () => {
  it('sends no request while the reference id is undefined', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useReferenceHistory(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('useAgent', () => {
  it('keeps the query disabled without an agent key', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useAgent(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });

  it('loads agent detail when a key is provided', async () => {
    getMock.mockResolvedValue(
      ok({
        manifest: {
          key: 'demo/agent',
          version: '1.0.0',
          description: 'test',
          permissions: { files: [], network: [] },
        },
        trust: 'trial',
        pinned: false,
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useAgent('demo/agent'), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalled();
  });
});

describe('useAgents', () => {
  it('exposes the agent list as pages', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useAgents(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([{ items: [], nextCursor: null }]);
    expect(result.current.hasNextPage).toBe(false);
  });
});

describe('usePackageBagDecision', () => {
  it('posts the decision with its approval to the package bag-decisions route and refreshes the bag', async () => {
    const approvalId = '55555555-5555-4555-8555-555555555555';
    postMock.mockResolvedValue(ok({ key: 'core/ref/one@r1' }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePackageBagDecision(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      key: 'core/reviewer',
      decision: 'retire',
      referenceId: '66666666-6666-4666-8666-666666666666',
      baseReferenceRev: 1,
      payloadHash: 'sha256:' + 'f'.repeat(64),
      approvalId,
    });
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packages/core%2Freviewer/bag-decisions');
    expect(options.approvalId).toBe(approvalId);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agentBag('core/reviewer'),
    });
  });
});
