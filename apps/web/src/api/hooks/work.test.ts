// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { err, ok } from '@ambrosio/kernel';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { queryKeys } from '../query-keys';
import {
  INTAKE_EVENT_INVALIDATIONS,
  INTAKE_SSE_EVENT_TYPES,
  RUN_EVENT_INVALIDATIONS,
  RUN_SSE_EVENT_TYPES,
  useApprovePlan,
  useConfirmIntake,
  useIntakeEvents,
  useRunEvents,
  useRuns,
  useSendIntakeQuestion,
} from './work';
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

const subscribeMock = vi.fn();

vi.mock('../sse', () => ({
  subscribeSse: (options: unknown): unknown => subscribeMock(options) as unknown,
}));

afterEach(() => {
  postMock.mockReset();
  getMock.mockReset();
  subscribeMock.mockReset();
});

describe('useRuns paging and retry', () => {
  it('exposes pages and stops when the cursor is exhausted', async () => {
    getMock
      .mockResolvedValueOnce(ok({ items: [], nextCursor: 'c2' }))
      .mockResolvedValueOnce(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useRuns(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    expect(result.current.data?.pages).toHaveLength(1);
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    const secondOptions = getMock.mock.calls[1]?.[1] as ApiRequestOptions | undefined;
    expect(secondOptions?.query?.cursor).toBe('c2');
    expect(result.current.hasNextPage).toBe(false);
  });

  it('does not retry client errors', async () => {
    getMock.mockResolvedValue(err({ status: 404, code: 'not_found', title: 'Missing' }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useRuns(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});

describe('event stream hooks', () => {
  it('subscribes to the intake stream path and invalidates on envelopes', async () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result, unmount } = renderHook(() => useIntakeEvents('intake-1'), {
      wrapper: createWrapper(queryClient),
    });
    const options = subscribeMock.mock.calls[0]?.[0] as {
      path: string;
      onEvent: (event: { id: string; type: string; data: unknown }) => void;
    };
    expect(options.path).toBe('/intake/intake-1/events');
    const envelope = {
      id: 'evt-1',
      type: 'dossier.stale',
      aggregate: 'intake',
      aggregateId: 'intake-1',
      occurredAt: '2026-01-01T00:00:00Z',
      actor: 'system',
      payload: {},
    };
    act(() => {
      options.onEvent({ id: 'evt-1', type: 'dossier.stale', data: envelope });
    });
    await waitFor(() => expect(result.current.status).toBe('open'));
    expect(result.current.lastEventId).toBe('evt-1');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.work.intake('intake-1') });
    unmount();
  });

  it('does not subscribe without an id and closes on unmount', () => {
    const close = vi.fn();
    subscribeMock.mockReturnValue({ close });
    const queryClient = new QueryClient();
    const idle = renderHook(() => useRunEvents(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(subscribeMock).not.toHaveBeenCalled();
    expect(idle.result.current.status).toBe('closed');
    const live = renderHook(() => useRunEvents('run-1'), { wrapper: createWrapper(queryClient) });
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    live.unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('SSE invalidation maps', () => {
  it('lists every intake stream event type', () => {
    expect(Object.keys(INTAKE_EVENT_INVALIDATIONS).sort()).toEqual(
      [...INTAKE_SSE_EVENT_TYPES].sort(),
    );
  });

  it('lists every run stream event type', () => {
    expect(Object.keys(RUN_EVENT_INVALIDATIONS).sort()).toEqual([...RUN_SSE_EVENT_TYPES].sort());
  });

  it('maps dossier.stale to the intake query prefix', () => {
    const keys = INTAKE_EVENT_INVALIDATIONS['dossier.stale']({
      id: 'evt-1',
      type: 'dossier.stale',
      aggregate: 'intake',
      aggregateId: 'intake-1',
      occurredAt: '2026-01-01T00:00:00Z',
      actor: 'system',
      payload: {},
    });
    expect(keys[0]).toEqual(queryKeys.work.intake('intake-1'));
  });
});

describe('useRuns pagination', () => {
  it('clamps limit to 200', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useRuns({ limit: 500 }), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.query?.limit).toBe(200);
  });
});

describe('useApprovePlan stale handling', () => {
  it('invalidates the plan query on stale without retrying', async () => {
    postMock.mockResolvedValue(
      err({
        status: 412,
        code: 'stale',
        title: 'Plan changed',
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: true } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useApprovePlan(), {
      wrapper: createWrapper(queryClient),
    });
    await expect(
      result.current.mutateAsync({
        id: 'plan-1',
        planHash: 'sha256:' + 'a'.repeat(64),
        approvalId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toBeTruthy();
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.work.plan('plan-1') });
    });
  });
});

describe('useConfirmIntake', () => {
  it('passes spec and dossier hashes with the approval id', async () => {
    const approvalId = '22222222-2222-4222-8222-222222222222';
    postMock.mockResolvedValue(
      ok({
        id: 'intake-1',
        workItemId: 'wi-1',
        depth: 'standard',
        depthReasons: [],
        budget: { minutes: 30, researchers: 1 },
        spent: { minutes: 0, researchers: 0 },
        dossier: null,
        dossierHash: null,
        stale: false,
        questions: [],
        sources: [],
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useConfirmIntake(), {
      wrapper: createWrapper(queryClient),
    });
    const specHash = 'sha256:' + 'b'.repeat(64);
    const dossierHash = 'sha256:' + 'c'.repeat(64);
    await result.current.mutateAsync({
      id: 'intake-1',
      specHash,
      dossierHash,
      approvalId,
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.approvalId).toBe(approvalId);
    expect(options?.body).toEqual({ specHash, dossierHash });
  });
});

describe('useSendIntakeQuestion', () => {
  it('sends the approval id for provider comment create', async () => {
    const approvalId = '33333333-3333-4333-8333-333333333333';
    postMock.mockResolvedValue(ok({ questionId: 'q-1', operation: { status: 'posted' } }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useSendIntakeQuestion(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      id: 'intake-1',
      questionId: 'q-1',
      approvalId,
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.approvalId).toBe(approvalId);
  });
});
