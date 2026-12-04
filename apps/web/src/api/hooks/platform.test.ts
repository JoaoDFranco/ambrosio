// SPDX-License-Identifier: Apache-2.0
import { EVENT_TYPES } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { err, MAX_PAGE_LIMIT, ok } from '@ambrosio/kernel';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import type { ApiError } from '../errors';
import { queryKeys } from '../query-keys';
import type { SseOptions, SseSubscription } from '../sse';
import {
  EVENT_INVALIDATIONS,
  HEALTH_REQUEST_TIMEOUT_MS,
  useApplyEcosystem,
  useApproval,
  useApproveOutboxMessage,
  useChatTurn,
  useEventStream,
  useHealth,
  useOutbox,
  useRestoreEcosystem,
  useSendOutboxMessage,
  useUpdateSettings,
  type ApplyEcosystemVariables,
} from './platform';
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
const subscribeMock = vi.fn<(options: SseOptions) => SseSubscription>();

vi.mock('../sse', () => ({
  subscribeSse: (options: SseOptions) => subscribeMock(options),
}));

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
  subscribeMock.mockReset();
});

const APPROVAL_ID = '11111111-1111-4111-8111-111111111111';

describe('EVENT_INVALIDATIONS', () => {
  it('lists a rule for every domain event type', () => {
    expect(Object.keys(EVENT_INVALIDATIONS).sort()).toEqual([...EVENT_TYPES].sort());
  });

  it('maps outbox.sent to the outbox query prefix', () => {
    expect(EVENT_INVALIDATIONS['outbox.sent']).toEqual([queryKeys.platform.outbox()]);
  });

  function isPrefixOf(prefix: readonly unknown[], key: readonly unknown[]): boolean {
    return prefix.every((part, index) => JSON.stringify(part) === JSON.stringify(key[index]));
  }

  function refreshes(type: keyof typeof EVENT_INVALIDATIONS, key: readonly unknown[]): boolean {
    return EVENT_INVALIDATIONS[type].some((prefix) => isPrefixOf(prefix, key));
  }

  it.each([
    ['agent.trusted', queryKeys.blueprints.agent('demo/agent')],
    ['agent.trusted', queryKeys.blueprints.agents({ limit: 20 })],
    ['agent.installed', queryKeys.blueprints.agent('demo/agent')],
    ['blueprint.published', queryKeys.blueprints.effective('demo/blueprint', { repo: 'r' })],
    ['reference.proposed', queryKeys.blueprints.agentBag('demo/agent', { layer: 'core' })],
    ['reference.decided', queryKeys.blueprints.referenceHistory('ref-1')],
    ['digest.created', queryKeys.learning.digests('weekly')],
    ['digest.created', queryKeys.learning.digests('daily', { limit: 10 })],
    ['ticket.drifted', queryKeys.tickets.linkDrift('PROJ-1')],
    ['ticket.placed', queryKeys.tickets.draft('draft-1')],
    ['proposal.decided', queryKeys.knowledge.unit('unit-key')],
    ['ku.revised', queryKeys.knowledge.unitHistory('unit-key', { limit: 5 })],
    ['plan.proposed', queryKeys.work.plans('work-1')],
    ['gate.decided', queryKeys.work.run('run-1')],
    ['finding.verdict', queryKeys.reviews.reviewFindings('review-1')],
    ['external_review.drafted', queryKeys.reviews.externalReviewDrafts('review-1')],
    ['approval.consumed', queryKeys.platform.approval(APPROVAL_ID)],
    ['ecosystem.scanned', queryKeys.platform.ecosystemScan('scan-1')],
    ['proposal.discarded_invalid', queryKeys.knowledge.proposals()],
    ['changeset.staged', queryKeys.knowledge.proposals({ limit: 10 })],
    ['changeset.published', queryKeys.knowledge.unit('unit-key')],
    ['changeset.reverted', queryKeys.knowledge.unitHistory('unit-key', { limit: 5 })],
    ['ku.contested', queryKeys.knowledge.unit('unit-key')],
    ['unit.classification_raised', queryKeys.knowledge.unitHistory('unit-key')],
  ] as const)('%s refreshes %j whatever the event aggregate id is', (type, key) => {
    expect(refreshes(type, key)).toBe(true);
  });

  it('maps event types without a cached view to an empty rule', () => {
    for (const type of [
      'source.event_recorded',
      'source.purged',
      'ecosystem.restored',
      'dream.stage_checkpointed',
      'signal.received',
      'brain.promoted',
      'project.created',
      'project.handoff_saved',
    ] as const) {
      expect(EVENT_INVALIDATIONS[type]).toEqual([]);
    }
  });

  it('does not refresh proposals when a unit is contested or its classification is raised', () => {
    expect(refreshes('ku.contested', queryKeys.knowledge.proposals())).toBe(false);
    expect(refreshes('unit.classification_raised', queryKeys.knowledge.proposals())).toBe(false);
  });

  it('does not refresh unrelated namespaces', () => {
    expect(refreshes('digest.created', queryKeys.learning.retrospectives())).toBe(false);
    expect(refreshes('agent.trusted', queryKeys.blueprints.list())).toBe(false);
  });

  it('refreshes matching cached queries when a stream event arrives', () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    renderHook(() => useEventStream(), { wrapper: createWrapper(queryClient) });

    const options = subscribeMock.mock.calls[0]?.[0];
    act(() => {
      options?.onEvent({
        id: 'evt-1',
        type: 'agent.trusted',
        data: {
          id: 'evt-1',
          type: 'agent.trusted',
          aggregate: 'agent',
          aggregateId: 'demo/agent@1.0.0',
          occurredAt: '2026-01-01T00:00:00Z',
          actor: 'system',
          payload: {},
        },
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['blueprints', 'agent'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.blueprints.agents() });
  });
});

describe('outbox approval hooks', () => {
  it('useSendOutboxMessage posts without an approval token and does not retry', async () => {
    postMock.mockResolvedValue(ok({ delivery: 'posted', message: { id: 'msg-1' } }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: true } } });
    const { result } = renderHook(() => useSendOutboxMessage(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ id: 'msg-1' });

    const sendOptions = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(sendOptions?.approvalId).toBeUndefined();
    expect(result.current.failureCount).toBe(0);
  });

  it('useApproveOutboxMessage passes approvalId unchanged', async () => {
    const approvalId = '11111111-1111-4111-8111-111111111111';
    postMock.mockResolvedValue(ok({ id: 'msg-1' }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useApproveOutboxMessage(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ id: 'msg-1', approvalId });

    const approveOptions = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(approveOptions?.approvalId).toBe(approvalId);
    expect(approveOptions?.schema).toBeDefined();
  });
});

describe('useApproval', () => {
  it('stays disabled until an id is provided', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useApproval(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });

  it('fetches when an id is set', async () => {
    getMock.mockResolvedValue(
      ok({
        id: '11111111-1111-4111-8111-111111111111',
        action: 'slack.post',
        status: 'issued',
        payloadHash: 'sha256:' + 'a'.repeat(64),
        createdAt: '2026-01-01T00:00:00Z',
        expiresAt: '2026-01-01T01:00:00Z',
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useApproval('11111111-1111-4111-8111-111111111111'), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalled();
  });
});

describe('outbox delivery', () => {
  it('useSendOutboxMessage invalidates the outbox list after delivery', async () => {
    postMock.mockResolvedValue(ok({ delivery: 'posted', message: { id: 'msg-1' } }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useSendOutboxMessage(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ id: 'msg-1' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.outbox() });
  });

  it('useSendOutboxMessage surfaces a stale error unchanged and sends only once', async () => {
    const problem: ApiError = { status: 409, code: 'stale', title: 'Stale payload' };
    postMock.mockResolvedValue(err(problem));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => useSendOutboxMessage(), {
      wrapper: createWrapper(queryClient),
    });

    await expect(result.current.mutateAsync({ id: 'msg-1' })).rejects.toMatchObject({
      status: 409,
      code: 'stale',
    });
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('useOutbox never requests more than the server page maximum', async () => {
    getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useOutbox({ limit: 1_000 }), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.query?.limit).toBe(MAX_PAGE_LIMIT);
    expect(result.current.data?.pages).toEqual([{ items: [], nextCursor: null }]);
  });
});

describe('useUpdateSettings', () => {
  it('invalidates settings and toggles after saving', async () => {
    putMock.mockResolvedValue(ok({ values: {} }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateSettings(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ values: {} });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.settings() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.toggles() });
  });
});

describe('ecosystem writes', () => {
  it('useApplyEcosystem passes approvalId unchanged and does not retry', async () => {
    postMock.mockResolvedValue(ok({ applied: [] }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => useApplyEcosystem(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ approvalId: APPROVAL_ID });

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/ecosystem/apply');
    expect(options.approvalId).toBe(APPROVAL_ID);
  });

  it('useRestoreEcosystem posts only the archive date without an approval id', async () => {
    postMock.mockResolvedValue(ok({ applied: 1, archiveDate: '2026-01-01' }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 3 } } });
    const { result } = renderHook(() => useRestoreEcosystem(), {
      wrapper: createWrapper(queryClient),
    });

    await result.current.mutateAsync({ date: '2026-01-01' });

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, options] = postMock.mock.calls[0] as [string, ApiRequestOptions];
    expect(path).toBe('/ecosystem/restore');
    expect(options.approvalId).toBeUndefined();
    expect(options.body).toEqual({ date: '2026-01-01' });
  });

  it('rejects apply variables without an approval id at the type level', () => {
    // @ts-expect-error approvalId is required to apply ecosystem changes
    const withoutApproval: ApplyEcosystemVariables = {};
    expect(withoutApproval).toEqual({});
  });
});

describe('useChatTurn', () => {
  const chatId = '77777777-7777-4777-8777-777777777777';

  it('posts the turn once and does not re-post for an equal request object', () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    const queryClient = new QueryClient();
    const { rerender } = renderHook(
      ({ message }: { message: string }) => useChatTurn(chatId, { message }),
      { wrapper: createWrapper(queryClient), initialProps: { message: 'Hello' } },
    );

    rerender({ message: 'Hello' });
    rerender({ message: 'Hello' });

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    const options = subscribeMock.mock.calls[0]?.[0];
    expect(options?.method).toBe('POST');
    expect(options?.path).toBe(`/chats/${chatId}/turns`);
    expect(options?.body).toEqual({ message: 'Hello' });
  });

  it('closes the stream on unmount and invalidates the chat as events arrive', () => {
    const closeMock = vi.fn();
    subscribeMock.mockReturnValue({ close: closeMock });
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result, unmount } = renderHook(() => useChatTurn(chatId, { message: 'Hello' }), {
      wrapper: createWrapper(queryClient),
    });

    const options = subscribeMock.mock.calls[0]?.[0];
    act(() => {
      options?.onEvent({ id: 'evt-9', type: 'agent', data: { kind: 'text', text: 'Hi' } });
    });

    expect(result.current.status).toBe('open');
    expect(result.current.lastEventId).toBe('evt-9');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.platform.chat(chatId) });

    unmount();
    expect(closeMock).toHaveBeenCalledTimes(1);
  });
});

describe('useHealth', () => {
  it('uses the platform health query key and does not retry on failure', async () => {
    getMock.mockResolvedValue(
      err({ status: 0, code: 'unavailable', title: 'Server unreachable', detail: '' }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useHealth(), { wrapper: createWrapper(queryClient) });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(queryKeys.platform.health())?.fetchStatus).toBe('idle');
  });

  it('binds a timeout signal to the health request', async () => {
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    getMock.mockImplementation(
      (_path, options?: ApiRequestOptions) =>
        new Promise((_, reject) => {
          const signal = options?.signal;
          if (signal === undefined) {
            reject(new Error('missing signal'));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useHealth(), { wrapper: createWrapper(queryClient) });

    act(() => {
      controller.abort();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock.mock.calls[0]?.[0]).toBe('/health');
    expect(timeoutSpy).toHaveBeenCalledWith(HEALTH_REQUEST_TIMEOUT_MS);
    timeoutSpy.mockRestore();
  });
});
