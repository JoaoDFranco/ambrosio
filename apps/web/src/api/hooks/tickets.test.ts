// SPDX-License-Identifier: Apache-2.0
import { MAX_PAGE_LIMIT } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { err, ok } from '@ambrosio/kernel';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import type { ApiError } from '../errors';
import { queryKeys } from '../query-keys';
import type { SseOptions, SseSubscription } from '../sse';
import {
  usePublishTicketDraft,
  useTicketDraft,
  useTicketDrafts,
  useTicketInterview,
  useTicketPreview,
  useTicketTreeValidations,
  useProposeDescriptionUpdate,
  useValidateTicketDraft,
  type PublishTicketDraftVariables,
} from './tickets';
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
const subscribeMock = vi.fn<(options: SseOptions) => SseSubscription>();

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

vi.mock('../sse', () => ({
  subscribeSse: (options: SseOptions) => subscribeMock(options),
}));

afterEach(() => {
  postMock.mockReset();
  getMock.mockReset();
  subscribeMock.mockReset();
});

const DRAFT_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const PAYLOAD_HASH = 'sha256:' + 'c'.repeat(64);

describe('useTicketDrafts', () => {
  it('caps the list limit at the server maximum', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    renderHook(() => useTicketDrafts({ limit: 500 }), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    const query = options?.query;
    expect(query?.limit).toBe(MAX_PAGE_LIMIT);
  });

  it('requests the next page with the previous nextCursor and stops on a null cursor', async () => {
    getMock
      .mockResolvedValueOnce(ok({ items: [], nextCursor: 'cursor-2' }))
      .mockResolvedValueOnce(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useTicketDrafts(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));

    await result.current.fetchNextPage();

    const secondOptions = getMock.mock.calls[1]?.[1] as ApiRequestOptions | undefined;
    expect(secondOptions?.query?.cursor).toBe('cursor-2');
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
    expect(result.current.data?.pages).toHaveLength(2);
    expect(result.current.data?.pages[0]?.nextCursor).toBe('cursor-2');
  });
});

describe('useTicketDraft', () => {
  it('sends no request while the draft id is undefined', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useTicketDraft(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('usePublishTicketDraft', () => {
  const variables: PublishTicketDraftVariables = {
    id: DRAFT_ID,
    approvalId: APPROVAL_ID,
    payloadHash: PAYLOAD_HASH,
    placement: { kind: 'backlog', boardId: '7' },
  };

  it('passes approvalId unchanged and posts the explicit placement choice', async () => {
    postMock.mockResolvedValue(ok({ draftId: DRAFT_ID }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => usePublishTicketDraft(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync(variables);

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe(`/ticket-drafts/${DRAFT_ID}/publish`);
    expect(options.approvalId).toBe(APPROVAL_ID);
    expect(options.body).toMatchObject({
      payloadHash: PAYLOAD_HASH,
      placement: { kind: 'backlog', boardId: '7' },
    });
    expect(options.body).not.toHaveProperty('id');
  });

  it('invalidates the draft, the drafts list and the preview after publishing', async () => {
    postMock.mockResolvedValue(ok({ draftId: DRAFT_ID }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePublishTicketDraft(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync(variables);

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tickets.draft(DRAFT_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tickets.drafts() });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.tickets.draftPreview(DRAFT_ID),
    });
  });

  it('surfaces an approval_invalid error unchanged and does not retry the publish', async () => {
    const problem: ApiError = { status: 403, code: 'approval_invalid', title: 'Invalid approval' };
    postMock.mockResolvedValue(err(problem));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => usePublishTicketDraft(), {
      wrapper: createWrapper(queryClient),
    });

    await expect(result.current.mutateAsync(variables)).rejects.toMatchObject({
      status: 403,
      code: 'approval_invalid',
    });
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('rejects variables without placement at the type level', () => {
    const withApprovalOnly = {
      id: DRAFT_ID,
      approvalId: APPROVAL_ID,
      payloadHash: PAYLOAD_HASH,
    };
    // @ts-expect-error placement has no default and must be chosen on every publish
    const withoutPlacement: PublishTicketDraftVariables = withApprovalOnly;
    expect(withoutPlacement.id).toBe(DRAFT_ID);
  });
});

describe('useTicketPreview', () => {
  it('passes boardId as a query parameter when provided', async () => {
    getMock.mockResolvedValue(
      ok({
        markdown: '# Title',
        providerBody: {},
        fieldMap: {},
        parent: null,
        payload: {},
        payloadHash: PAYLOAD_HASH,
        placementPlan: [],
        iterationOptions: [],
        citations: [],
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useTicketPreview(DRAFT_ID, '42'), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    const [, options] = getMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(options.query).toEqual({ boardId: '42' });
  });
});

describe('useTicketTreeValidations', () => {
  const CHILD_ID = '44444444-4444-4444-8444-444444444444';

  it('validates children with draftValidation keys and stable query options', async () => {
    postMock.mockResolvedValue(
      ok({
        flavour: 'core/spike',
        specHash: PAYLOAD_HASH,
        ready: true,
        results: [],
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useTicketTreeValidations([CHILD_ID], true), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(postMock).toHaveBeenCalledWith(
      `/ticket-drafts/${CHILD_ID}/validate`,
      expect.any(Object),
    );
    const cached = queryClient.getQueryCache().find({
      queryKey: queryKeys.tickets.draftValidation(CHILD_ID),
    });
    expect(cached).toBeDefined();
    expect(cached?.options).toMatchObject({
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      retry: false,
    });
    expect(result.current.byDraftId[CHILD_ID]?.ready).toBe(true);
  });
});

describe('useValidateTicketDraft', () => {
  it('invalidates the draft and the preview because the payload hash changes', async () => {
    postMock.mockResolvedValue(ok({ ok: true, rules: [] }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useValidateTicketDraft(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ id: DRAFT_ID });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tickets.draft(DRAFT_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.tickets.draftPreview(DRAFT_ID),
    });
  });
});

describe('useProposeDescriptionUpdate', () => {
  it('sends approvalId for description updates and sets retry to false', async () => {
    postMock.mockRejectedValueOnce(
      Object.assign(new Error('temporary'), {
        status: 503,
        code: 'unavailable',
        title: 'unavailable',
      }),
    );
    postMock.mockResolvedValue(
      ok({
        draftId: DRAFT_ID,
        operation: { status: 'succeeded' },
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => useProposeDescriptionUpdate(), {
      wrapper: createWrapper(queryClient),
    });

    await expect(
      result.current.mutateAsync({ id: DRAFT_ID, approvalId: APPROVAL_ID }),
    ).rejects.toBeDefined();

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).toHaveBeenCalledWith(
      `/ticket-drafts/${DRAFT_ID}/description-update`,
      expect.objectContaining({ approvalId: APPROVAL_ID }),
    );
  });
});

describe('useTicketInterview', () => {
  it('posts the interview message once and does not re-post for an equal request object', () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    const queryClient = new QueryClient();
    const { rerender } = renderHook(
      ({ message }: { message: string }) => useTicketInterview(DRAFT_ID, { message }),
      { wrapper: createWrapper(queryClient), initialProps: { message: 'Scope?' } },
    );

    rerender({ message: 'Scope?' });
    rerender({ message: 'Scope?' });

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    const options = subscribeMock.mock.calls[0]?.[0];
    expect(options?.method).toBe('POST');
    expect(options?.path).toBe(`/ticket-drafts/${DRAFT_ID}/interview`);
    expect(options?.body).toEqual({ message: 'Scope?' });
  });

  it('starts a new stream when the message changes and closes the previous one', () => {
    const closeMock = vi.fn();
    subscribeMock.mockReturnValue({ close: closeMock });
    const queryClient = new QueryClient();
    const { rerender } = renderHook(
      ({ message }: { message: string }) => useTicketInterview(DRAFT_ID, { message }),
      { wrapper: createWrapper(queryClient), initialProps: { message: 'First' } },
    );

    rerender({ message: 'Second' });

    expect(subscribeMock).toHaveBeenCalledTimes(2);
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock.mock.calls[1]?.[0].body).toEqual({ message: 'Second' });
  });

  it('does not subscribe without a draft id and closes the stream on unmount', () => {
    const closeMock = vi.fn();
    subscribeMock.mockReturnValue({ close: closeMock });
    const queryClient = new QueryClient();
    const { result, rerender, unmount } = renderHook(
      ({ id }: { id: string | undefined }) => useTicketInterview(id, { message: 'Hi' }),
      {
        wrapper: createWrapper(queryClient),
        initialProps: { id: undefined as string | undefined },
      },
    );
    expect(subscribeMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe('closed');

    rerender({ id: DRAFT_ID });
    unmount();

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('records events and the last event id and invalidates the draft and preview per event', () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useTicketInterview(DRAFT_ID, { message: 'Hi' }), {
      wrapper: createWrapper(queryClient),
    });

    const options = subscribeMock.mock.calls[0]?.[0];
    act(() => {
      options?.onEvent({ id: 'evt-1', type: 'agent', data: { kind: 'text', text: 'ok' } });
    });

    expect(result.current.status).toBe('open');
    expect(result.current.lastEventId).toBe('evt-1');
    expect(result.current.events).toHaveLength(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tickets.draft(DRAFT_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.tickets.draftPreview(DRAFT_ID),
    });
  });
});
