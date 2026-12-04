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
  useCockpitSession,
  useCockpitVerdict,
  useDebate,
  useHoverExplain,
  useHoverFollowUp,
  useLockHoverPreference,
  useRefereeDebate,
  useStartDebate,
} from './validation-v2';

const getMock = vi.fn();
const postMock = vi.fn();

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

function wrapper({ children }: { children: ReactNode }) {
  return createElement(
    WorkspaceSlugProvider,
    { slug: 'ws-oss-feature' },
    createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      children,
    ),
  );
}

const ID = '018f1234-5678-7890-abcd-ef1234567890';
const HASH = `sha256:${'a'.repeat(64)}`;
const SHA = `git:${'b'.repeat(40)}`;

afterEach(() => {
  getMock.mockReset();
  postMock.mockReset();
});

describe('verification cockpit, debate and hover hooks', () => {
  it('reads a cockpit session with the mode as a query parameter', async () => {
    getMock.mockResolvedValue(ok({ claims: [] }));
    const { result } = renderHook(() => useCockpitSession('s1', 'claim_vs_code'), { wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe('/cockpit/sessions/s1');
    expect((getMock.mock.calls[0]?.[1] as ApiRequestOptions).query).toEqual({
      mode: 'claim_vs_code',
    });
  });

  it('sends the ground-truth SHA with a verdict', async () => {
    postMock.mockResolvedValue(ok({ outcome: 'recorded' }));
    const { result } = renderHook(() => useCockpitVerdict(), { wrapper });
    await result.current.mutateAsync({
      mode: 'claim_vs_code',
      claimId: 'c1',
      verdict: 'verify',
      baseRev: 2,
      payloadHash: HASH,
      groundTruthSha: SHA,
    });
    expect(postMock.mock.calls[0]?.[0]).toBe('/cockpit/verdict');
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toMatchObject({
      groundTruthSha: SHA,
    });
  });

  it('surfaces a changed ground truth as a 409 ApiError without retrying', async () => {
    postMock.mockResolvedValue(
      err({ status: 409, code: 'ground_truth_changed', title: 'Ground truth changed' }),
    );
    const { result } = renderHook(() => useCockpitVerdict(), { wrapper });
    await expect(
      result.current.mutateAsync({
        mode: 'claim_vs_code',
        claimId: 'c1',
        verdict: 'verify',
        baseRev: 2,
        payloadHash: HASH,
        groundTruthSha: SHA,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'ground_truth_changed' });
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('reads a debate and posts referee decisions to its route', async () => {
    getMock.mockResolvedValue(ok({ id: ID }));
    postMock.mockResolvedValue(ok({ id: ID }));
    const read = renderHook(() => useDebate(ID), { wrapper });
    await waitFor(() => {
      expect(read.result.current.isSuccess).toBe(true);
    });
    expect(getMock.mock.calls[0]?.[0]).toBe(`/debate/${ID}`);
    const referee = renderHook(() => useRefereeDebate(), { wrapper });
    await referee.result.current.mutateAsync({
      id: ID,
      request: { critiqueId: 'k1', action: 'agree_with_refuter' },
    });
    expect(postMock.mock.calls[0]?.[0]).toBe(`/debate/${ID}/referee`);
  });

  it('starts a debate on the start route', async () => {
    postMock.mockResolvedValue(ok({ id: ID }));
    const { result } = renderHook(() => useStartDebate(), { wrapper });
    await result.current.mutateAsync({
      specId: 'spec-1',
      authorFamily: { familyId: 'a', kind: 'frontier_cloud' },
    });
    expect(postMock.mock.calls[0]?.[0]).toBe('/debate/start');
  });

  it('reads the hover explainer once per range and answers repeats from the cache', async () => {
    postMock.mockResolvedValue(ok({ symbol: 'run' }));
    const request = {
      repoSlug: 'repo',
      filePath: 'src/a.ts',
      blobSha: 'abc',
      astNodeRange: { startByte: 1, endByte: 9 },
    };
    const first = renderHook(() => useHoverExplain(request), { wrapper });
    await waitFor(() => {
      expect(first.result.current.isSuccess).toBe(true);
    });
    first.rerender();
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0]).toBe('/code/hover-explain');
  });

  it('does not request the hover explainer without a range', () => {
    renderHook(() => useHoverExplain(undefined), { wrapper });
    expect(postMock).not.toHaveBeenCalled();
  });

  it('posts follow-up questions and preference locks to their routes', async () => {
    postMock.mockResolvedValue(ok({ proposalId: ID }));
    const followUp = renderHook(() => useHoverFollowUp(), { wrapper });
    await followUp.result.current.mutateAsync({ cardId: 'card', question: 'why?' });
    const lock = renderHook(() => useLockHoverPreference(), { wrapper });
    await lock.result.current.mutateAsync({ cardId: 'card', baseRev: 0, payloadHash: HASH });
    expect(postMock.mock.calls.map((call) => call[0] as string)).toEqual([
      '/code/hover-explain/follow-up',
      '/code/hover-explain/lock-preference',
    ]);
  });
});
