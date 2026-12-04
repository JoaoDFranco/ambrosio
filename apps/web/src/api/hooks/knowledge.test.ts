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
  useContest,
  useDecideProposal,
  useDreamEvents,
  useDreamStatus,
  useExplainerExportHtml,
  useIngest,
  useIngestProposals,
  useLibraryBookExport,
  useMountProjectBook,
  usePauseDream,
  usePromoteExplainer,
  useResolveContest,
  useResumeDream,
  useStartDreamRun,
  useUnit,
  useUpdateBookOutline,
} from './knowledge';
import { WorkspaceSlugProvider, configureActiveWorkspace } from '../workspace';

function createWrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(
      WorkspaceSlugProvider,
      { slug: 'ws-oss-feature' },
      createElement(QueryClientProvider, { client: queryClient }, children),
    );
}

const HASH = `sha256:${'a'.repeat(64)}`;
const CONTEST_ID = '11111111-1111-4111-8111-111111111111';
const postMock = vi.fn();
const getMock = vi.fn();
const putMock = vi.fn();
const subscribeMock = vi.fn();

vi.mock('../sse', () => ({
  subscribeSse: (options: unknown): unknown => subscribeMock(options) as unknown,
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

describe('useUnit', () => {
  it('stays disabled without a unit key', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useUnit(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('useIngest', () => {
  it('sends multipart FormData through the shared client', async () => {
    postMock.mockResolvedValue(
      ok({ id: 'ing-1', status: 'running', startedAt: '2026-01-01T00:00:00Z' }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: true } } });
    const { result } = renderHook(() => useIngest(), {
      wrapper: createWrapper(queryClient),
    });
    const file = new File(['content'], 'doc.pdf', { type: 'application/pdf' });
    await result.current.mutateAsync({ file, fields: { note: 'scan' } });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.formData).toBeInstanceOf(FormData);
    expect(result.current.failureCount).toBe(0);
  });
});

describe('useExplainerExportHtml', () => {
  it('requests text/html through responseType text', async () => {
    getMock.mockResolvedValue(ok('<p>x</p>'));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useExplainerExportHtml('exp-1'), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.responseType).toBe('text');
  });
});

describe('useIngestProposals', () => {
  it('pages through proposals until the cursor ends', async () => {
    getMock
      .mockResolvedValueOnce(ok({ items: [], nextCursor: 'n2' }))
      .mockResolvedValueOnce(ok({ items: [], nextCursor: null }));
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useIngestProposals('ing-1', { limit: 500 }), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const first = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(first?.query?.limit).toBe(200);
    expect(result.current.hasNextPage).toBe(true);
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    const second = getMock.mock.calls[1]?.[1] as ApiRequestOptions | undefined;
    expect(second?.query?.cursor).toBe('n2');
    expect(result.current.hasNextPage).toBe(false);
  });
});

describe('useUpdateBookOutline', () => {
  it('puts the outline text without the key and invalidates it', async () => {
    putMock.mockResolvedValue(
      ok({ key: 'team/book-1', outline: '# Chapter 1', updatedAt: '2026-01-01T00:00:00Z' }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateBookOutline(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({ key: 'team/book-1', outline: '# Chapter 1' });
    expect(putMock).toHaveBeenCalledTimes(1);
    const options = putMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ outline: '# Chapter 1' });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.knowledge.bookOutline('team/book-1'),
    });
  });

  it('surfaces a rejected outline update without invalidating', async () => {
    putMock.mockResolvedValue(err({ status: 422, code: 'invalid', title: 'Invalid outline' }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateBookOutline(), {
      wrapper: createWrapper(queryClient),
    });
    await expect(
      result.current.mutateAsync({ key: 'team/book-1', outline: '# Chapter 1' }),
    ).rejects.toBeTruthy();
    expect(putMock).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe('usePromoteExplainer', () => {
  it('posts the review note without the id and invalidates related keys', async () => {
    postMock.mockResolvedValue(
      ok({
        id: 'prop-2',
        proposal: {
          kind: 'ku_update',
          target: 'team/unit',
          rationale: 'r',
          evidence: [{ kind: 'code', refs: ['a'] }],
          status: 'pending',
        },
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePromoteExplainer(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({ id: 'exp-1', reviewNote: 'looks right' });
    expect(postMock).toHaveBeenCalledTimes(1);
    const path = postMock.mock.calls[0]?.[0] as string;
    expect(path).toContain('exp-1');
    expect(path).not.toContain('decision');
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ reviewNote: 'looks right' });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.knowledge.explainer('exp-1'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.knowledge.proposals() });
  });

  it('surfaces a rejected promotion without invalidating or deciding the proposal', async () => {
    postMock.mockResolvedValue(err({ status: 409, code: 'conflict', title: 'Conflict' }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePromoteExplainer(), {
      wrapper: createWrapper(queryClient),
    });
    await expect(
      result.current.mutateAsync({ id: 'exp-1', reviewNote: 'looks right' }),
    ).rejects.toBeTruthy();
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe('useDecideProposal', () => {
  it('invalidates proposal, unit and history keys after a decision', async () => {
    postMock.mockResolvedValue(
      ok({
        id: 'prop-1',
        proposal: {
          kind: 'ku_update',
          target: 'team/unit',
          rationale: 'because',
          evidence: [{ kind: 'code', refs: ['a'] }],
          status: 'accepted',
        },
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useDecideProposal(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      id: 'prop-1',
      decision: 'accept',
      baseRev: 3,
      payloadHash: HASH,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.knowledge.unit('team/unit'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.knowledge.unitHistory('team/unit'),
    });
  });
});

describe('useDecideProposal bodies', () => {
  const proposalReply = ok({
    id: 'prop-1',
    proposal: {
      kind: 'ku_update',
      target: 'team/unit',
      rationale: 'because',
      evidence: [{ kind: 'code', refs: ['a'] }],
      status: 'accepted',
    },
  });

  it('sends base revision and payload hash with an accept and keeps the id out of the body', async () => {
    postMock.mockResolvedValue(proposalReply);
    const { result } = renderHook(() => useDecideProposal(), {
      wrapper: createWrapper(new QueryClient()),
    });
    await result.current.mutateAsync({
      id: 'prop-1',
      decision: 'accept',
      baseRev: 4,
      payloadHash: HASH,
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ decision: 'accept', baseRev: 4, payloadHash: HASH });
  });

  it('sends the binding with an edit and a merge', async () => {
    postMock.mockResolvedValue(proposalReply);
    const { result } = renderHook(() => useDecideProposal(), {
      wrapper: createWrapper(new QueryClient()),
    });
    await result.current.mutateAsync({
      id: 'prop-1',
      decision: 'edit',
      statement: 's',
      body: 'b',
      baseRev: 1,
      payloadHash: HASH,
    });
    await result.current.mutateAsync({
      id: 'prop-1',
      decision: 'merge',
      intoUnitKey: 'team/other',
      baseRev: 2,
      payloadHash: HASH,
    });
    const edit = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    const merge = postMock.mock.calls[1]?.[1] as ApiRequestOptions | undefined;
    expect(edit?.body).toMatchObject({ decision: 'edit', baseRev: 1, payloadHash: HASH });
    expect(merge?.body).toMatchObject({ decision: 'merge', intoUnitKey: 'team/other', baseRev: 2 });
  });
});

describe('contest hooks', () => {
  it('stays disabled without a contest id', () => {
    const { result } = renderHook(() => useContest(undefined), {
      wrapper: createWrapper(new QueryClient()),
    });
    expect(result.current.fetchStatus).toBe('idle');
  });

  it('posts a resolution to the contest resolution path without the id in the body', async () => {
    postMock.mockResolvedValue(
      ok({
        id: CONTEST_ID,
        status: 'resolved',
        unitKey: 'team/unit',
        sides: [
          { kind: 'incumbent', unitRef: 'team/unit@1', statement: 'a' },
          { kind: 'challenger', proposalId: CONTEST_ID, statement: 'b' },
        ],
        openedAt: '2026-01-01T00:00:00Z',
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useResolveContest(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      id: CONTEST_ID,
      decision: 'reject',
      basis: 'evidence',
      reason: 'stronger evidence',
    });
    expect(postMock.mock.calls[0]?.[0]).toBe(`/contests/${CONTEST_ID}/resolution`);
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({
      decision: 'reject',
      basis: 'evidence',
      reason: 'stronger evidence',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.knowledge.contests() });
  });
});

describe('Dream hooks', () => {
  it('reads status and posts run, pause and resume to their routes', async () => {
    const status = { state: 'idle', stage: null, cursor: null, leaseEpoch: 0 };
    getMock.mockResolvedValue(ok(status));
    postMock.mockResolvedValue(ok(status));
    const wrapper = createWrapper(new QueryClient());
    const statusHook = renderHook(() => useDreamStatus(), { wrapper });
    await waitFor(() => expect(statusHook.result.current.isSuccess).toBe(true));
    expect(getMock.mock.calls[0]?.[0]).toBe('/dream/status');

    const pause = renderHook(() => usePauseDream(), { wrapper });
    await pause.result.current.mutateAsync();
    const resume = renderHook(() => useResumeDream(), { wrapper });
    await resume.result.current.mutateAsync();
    expect(postMock.mock.calls.map((call) => call[0] as string)).toEqual([
      '/dream/pause',
      '/dream/resume',
    ]);
  });

  it('starts a staged run with the stage number', async () => {
    postMock.mockResolvedValue(
      ok({ id: CONTEST_ID, mode: 'stage', status: 'running', startedAt: '2026-01-01T00:00:00Z' }),
    );
    const { result } = renderHook(() => useStartDreamRun(), {
      wrapper: createWrapper(new QueryClient()),
    });
    await result.current.mutateAsync({ mode: 'stage', stage: 3 });
    expect(postMock.mock.calls[0]?.[0]).toBe('/dream/runs');
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ mode: 'stage', stage: 3 });
  });

  it('collects known Dream events and ignores other event types', () => {
    const close = vi.fn();
    subscribeMock.mockReturnValue({ close });
    const { result, unmount } = renderHook(() => useDreamEvents(), {
      wrapper: createWrapper(new QueryClient()),
    });
    const options = subscribeMock.mock.calls[0]?.[0] as {
      path: string;
      onEvent: (event: { id?: string; type: string; data: unknown }) => void;
    };
    expect(options.path).toBe('/dream/events');
    act(() => {
      options.onEvent({ id: 'd-1', type: 'stage_started', data: { stage: 1 } });
      options.onEvent({ id: 'd-2', type: 'heartbeat', data: {} });
    });
    expect(result.current.events.map((event) => event.type)).toEqual(['stage_started']);
    expect(result.current.status).toBe('open');
    unmount();
    expect(close).toHaveBeenCalled();
  });
});

describe('Dream events workspace binding', () => {
  afterEach(() => {
    configureActiveWorkspace(() => undefined);
  });

  it('does not subscribe while another workspace is active', () => {
    configureActiveWorkspace(() => 'other-workspace');
    renderHook(() => useDreamEvents(), { wrapper: createWrapper(new QueryClient()) });
    expect(subscribeMock).not.toHaveBeenCalled();
  });

  it('subscribes when the provider workspace is the active one', () => {
    subscribeMock.mockReturnValue({ close: vi.fn() });
    configureActiveWorkspace(() => 'ws-oss-feature');
    renderHook(() => useDreamEvents(), { wrapper: createWrapper(new QueryClient()) });
    expect(subscribeMock).toHaveBeenCalledTimes(1);
  });
});

describe('library hooks', () => {
  it('requests the export in the chosen format as text', async () => {
    getMock.mockResolvedValue(ok('# Title'));
    const { result } = renderHook(() => useLibraryBookExport('team/book', 'md', HASH), {
      wrapper: createWrapper(new QueryClient()),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock.mock.calls[0]?.[0]).toBe('/library/books/team%2Fbook/export');
    const options = getMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.query).toEqual({ format: 'md' });
    expect(options?.responseType).toBe('text');
  });

  it('requests the export again when the book revision hash changes', async () => {
    getMock.mockResolvedValue(ok('# Title'));
    const other = `sha256:${'d'.repeat(64)}`;
    const queryClient = new QueryClient();
    const { result, rerender } = renderHook(
      ({ hash }: { hash: string }) => useLibraryBookExport('team/book', 'md', hash),
      { wrapper: createWrapper(queryClient), initialProps: { hash: HASH } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender({ hash: other });
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
  });

  it('stays disabled until the book revision hash is known', () => {
    const { result } = renderHook(() => useLibraryBookExport('team/book', 'md', undefined), {
      wrapper: createWrapper(new QueryClient()),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });

  it('mounts a book on a project by slug without the slug in the body', async () => {
    postMock.mockResolvedValue(
      ok({
        projectSlug: 'demo',
        key: 'team/book',
        access: 'read_only',
        mountedAt: '2026-01-01T00:00:00Z',
      }),
    );
    const { result } = renderHook(() => useMountProjectBook(), {
      wrapper: createWrapper(new QueryClient()),
    });
    await result.current.mutateAsync({ slug: 'demo', key: 'team/book', access: 'read_only' });
    expect(postMock.mock.calls[0]?.[0]).toBe('/projects/demo/book-mounts');
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ key: 'team/book', access: 'read_only' });
  });
});
