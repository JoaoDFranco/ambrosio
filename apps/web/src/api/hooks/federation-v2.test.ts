// SPDX-License-Identifier: Apache-2.0
import { err, ok } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { WorkspaceSlugProvider } from '../workspace';
import {
  useAdmissionDecisions,
  useBrainMounts,
  useCollabAudit,
  useIgnoreSignal,
  useInjectTransferBook,
  usePromoteBrain,
  usePutCollabAcl,
  usePutSignalRules,
  useProceedSignal,
  useTeamOutbox,
  useWithdrawTeamOutboxItem,
} from './federation-v2';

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

const HASH = `sha256:${'a'.repeat(64)}`;
const APPROVAL = '018f1234-5678-7890-abcd-ef1234567890';

afterEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  putMock.mockReset();
});

describe('federation, collaboration and signal hooks', () => {
  it.each([
    ['mounts', () => useBrainMounts(), '/brain/mounts'],
    ['team outbox', () => useTeamOutbox({ status: 'pending' }), '/team-outbox'],
    [
      'admission decisions',
      () => useAdmissionDecisions({ horizon: 'team' }),
      '/admission/decisions',
    ],
    ['audit ledger', () => useCollabAudit('room-1'), '/collab/rooms/room-1/audit'],
  ] as readonly (readonly [string, () => { isSuccess: boolean }, string])[])(
    'reads the %s route',
    async (_name, hook, path) => {
      getMock.mockResolvedValue(ok({ items: [], nextCursor: null }));
      const { result } = renderHook(hook, { wrapper });
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });
      expect(getMock.mock.calls[0]?.[0]).toBe(path);
    },
  );

  it('usePromoteBrain sends the approval id as the approval header option and in the body', async () => {
    postMock.mockResolvedValue(ok({ promoted: ['a'], blocked: [] }));
    const { result } = renderHook(() => usePromoteBrain(), { wrapper });
    await result.current.mutateAsync({
      scope: 'team:team-alpha',
      items: ['a'],
      baseRev: 3,
      payloadHash: HASH,
      approvalId: APPROVAL,
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions;
    expect(postMock.mock.calls[0]?.[0]).toBe('/brain/promote');
    expect(options.approvalId).toBe(APPROVAL);
    expect(options.body).toMatchObject({ baseRev: 3, payloadHash: HASH });
  });

  it.each([
    ['promote', () => usePromoteBrain(), 'post'],
    ['inject', () => useInjectTransferBook(), 'post'],
    ['access rules', () => usePutCollabAcl(), 'put'],
  ] as const)(
    'surfaces a 409 from %s as an ApiError without retrying',
    async (_name, hook, verb) => {
      const conflict = { status: 409, code: 'conflict', title: 'Base revision changed' };
      const mock = verb === 'post' ? postMock : putMock;
      mock.mockResolvedValue(err(conflict));
      const { result } = renderHook(
        hook as () => { mutateAsync: (input: never) => Promise<unknown> },
        {
          wrapper,
        },
      );
      await expect(
        result.current.mutateAsync({ id: 'x', roomId: 'x', request: {} } as never),
      ).rejects.toMatchObject({ status: 409 });
      expect(mock).toHaveBeenCalledTimes(1);
    },
  );

  it('useWithdrawTeamOutboxItem posts to the withdraw route', async () => {
    postMock.mockResolvedValue(ok({ id: 'o1' }));
    const { result } = renderHook(() => useWithdrawTeamOutboxItem(), { wrapper });
    await result.current.mutateAsync('o1');
    expect(postMock.mock.calls[0]?.[0]).toBe('/team-outbox/o1/withdraw');
  });

  it('useInjectTransferBook posts the book hash, base revision and payload hash', async () => {
    postMock.mockResolvedValue(ok({ id: 't1', changesetId: null, promoted: [], blocked: [] }));
    const { result } = renderHook(() => useInjectTransferBook(), { wrapper });
    await result.current.mutateAsync({
      id: 't1',
      request: { bookAstSha256: HASH, baseRev: 4, payloadHash: HASH, approvalId: APPROVAL },
    });
    expect(postMock.mock.calls[0]?.[0]).toBe('/transfer-books/t1/inject');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      bookAstSha256: HASH,
      baseRev: 4,
      payloadHash: HASH,
      approvalId: APPROVAL,
    });
  });

  it('usePutCollabAcl puts the rules with the approval id', async () => {
    putMock.mockResolvedValue(ok({ roomId: 'room-1', revision: 2, rules: [] }));
    const { result } = renderHook(() => usePutCollabAcl(), { wrapper });
    await result.current.mutateAsync({
      roomId: 'room-1',
      request: { rules: [], baseRevision: 1, payloadHash: HASH, approvalId: APPROVAL },
    });
    expect(putMock.mock.calls[0]?.[0]).toBe('/collab/rooms/room-1/acl');
    expect((putMock.mock.calls[0]?.[1] as ApiRequestOptions).approvalId).toBe(APPROVAL);
  });

  it('useProceedSignal and useIgnoreSignal post the choice without the id in the body', async () => {
    postMock.mockResolvedValue(ok({ id: 's1' }));
    const proceed = renderHook(() => useProceedSignal(), { wrapper });
    await proceed.result.current.mutateAsync({ id: 's1', choice: 'park_in_hub' });
    expect(postMock.mock.calls[0]?.[0]).toBe('/signals/s1/proceed');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      choice: 'park_in_hub',
    });
    const ignore = renderHook(() => useIgnoreSignal(), { wrapper });
    await ignore.result.current.mutateAsync({ id: 's1', mute: '24h' });
    expect(postMock.mock.calls[1]?.[0]).toBe('/signals/s1/ignore');
    expect((postMock.mock.calls[1]?.[1] as ApiRequestOptions).body).toEqual({ mute: '24h' });
  });

  it('usePutSignalRules puts the whole rule list', async () => {
    putMock.mockResolvedValue(ok({ items: [] }));
    const { result } = renderHook(() => usePutSignalRules(), { wrapper });
    await result.current.mutateAsync({ rules: [] });
    expect(putMock.mock.calls[0]?.[0]).toBe('/signals/rules');
    expect((putMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({ rules: [] });
  });
});
