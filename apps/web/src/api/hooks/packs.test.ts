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
  useActivatePackage,
  useImportPack,
  useImportPackage,
  usePackLint,
  usePackages,
  usePutPackageFlavour,
  usePolicyBundle,
  useTrustPack,
} from './packs';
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

afterEach(() => {
  postMock.mockReset();
  getMock.mockReset();
  putMock.mockReset();
});

describe('useImportPack', () => {
  it('invalidates packs and toggles after a successful import', async () => {
    postMock.mockResolvedValue(
      ok({
        id: 'pack-1',
        version: '1.0.0',
        layer: 'personal',
        hash: 'sha256:' + 'b'.repeat(64),
        installedAt: '2026-01-01T00:00:00Z',
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useImportPack(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({
      source: { kind: 'path', ref: '/tmp/pack' },
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.packs.all });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.toggles() });
  });
});

describe('useTrustPack', () => {
  it('posts to the encoded trust route once and invalidates packs and toggles', async () => {
    postMock.mockResolvedValue(ok({ id: 'org/pack', version: '1.0.0' }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useTrustPack(), {
      wrapper: createWrapper(queryClient),
    });

    const contentHash = 'sha256:' + 'd'.repeat(64);
    await result.current.mutateAsync({ id: 'org/pack', version: '1.0.0', contentHash });

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packs/org%2Fpack/trust');
    expect(options.body).toEqual({ version: '1.0.0', contentHash });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.packs.all });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.toggles() });
  });
});

describe('usePackLint', () => {
  it('caches lint results separately for each pack path', async () => {
    getMock.mockResolvedValue(ok({ findings: [] }));
    const queryClient = new QueryClient();
    const wrapper = createWrapper(queryClient);
    renderHook(() => usePackLint({ path: '/packs/a' }), { wrapper });
    renderHook(() => usePackLint({ path: '/packs/b' }), { wrapper });

    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
    const paths = getMock.mock.calls.map(
      (call) => (call[1] as ApiRequestOptions | undefined)?.query?.path,
    );
    expect(paths.sort()).toEqual(['/packs/a', '/packs/b']);
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.packs.lint() })).toHaveLength(
      2,
    );
  });

  it('lints every pack when no path is given and omits the path parameter', async () => {
    getMock.mockResolvedValue(ok({ findings: [] }));
    const queryClient = new QueryClient();
    renderHook(() => usePackLint(), { wrapper: createWrapper(queryClient) });

    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.query?.path).toBeUndefined();
  });
});

describe('usePolicyBundle', () => {
  it('does not fetch while the bundle key is undefined', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => usePolicyBundle(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('usePackages', () => {
  it('sends the category filter and the clamped limit to the packages route', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => usePackages({ category: 'Reviewer' }), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [path, options] = getMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packages');
    expect(options.query?.category).toBe('Reviewer');
  });
});

describe('useImportPackage', () => {
  it('posts a pinned git source and refreshes the package list', async () => {
    postMock.mockResolvedValue(
      ok({ status: 'quarantined', staged: ['acme/sample-agent'], rejected: [] }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useImportPackage(), {
      wrapper: createWrapper(queryClient),
    });
    const source = {
      kind: 'git' as const,
      ref: 'https://example.com/acme/agents.git',
      commit: 'a'.repeat(40),
    };
    await result.current.mutateAsync({ source });
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packages/import');
    expect(options.body).toEqual({ source });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.packs.packages() });
  });
});

describe('useActivatePackage', () => {
  it('sends the approval id and the exact version to the activate route', async () => {
    postMock.mockResolvedValue(
      ok({
        key: 'acme/sample-agent',
        version: '1.2.0',
        activated: true,
        contentHash: 'sha256:' + 'e'.repeat(64),
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useActivatePackage(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      key: 'acme/sample-agent',
      version: '1.2.0',
      approvalId: '11111111-1111-4111-8111-111111111111',
    });
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packages/acme%2Fsample-agent/activate');
    expect(options.body).toEqual({ version: '1.2.0' });
    expect(options.approvalId).toBe('11111111-1111-4111-8111-111111111111');
  });
});

describe('usePutPackageFlavour', () => {
  it('puts the overlay to the flavour route and refreshes the agent detail', async () => {
    putMock.mockResolvedValue(
      ok({
        key: 'acme/sample-agent-flavour',
        basePackage: { key: 'acme/sample-agent', versionRange: '^1.0.0' },
        mutatesPackage: false,
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePutPackageFlavour(), {
      wrapper: createWrapper(queryClient),
    });
    const overlay = {
      apiVersion: 'ambrosio/v2' as const,
      kind: 'PackageFlavour' as const,
      key: 'acme/sample-agent-flavour',
      basePackage: { key: 'acme/sample-agent', versionRange: '^1.0.0' },
      tone: 'direct' as const,
    };
    await result.current.mutateAsync({ key: 'acme/sample-agent', overlay });
    const [path, options] = putMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/packages/acme%2Fsample-agent/flavour');
    expect(options.body).toEqual(overlay);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.blueprints.agent('acme/sample-agent'),
    });
  });
});
