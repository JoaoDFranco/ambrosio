// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { err, ok } from '@ambrosio/kernel';

import type { ApiClient, ApiRequestOptions } from '../client';
import type * as clientModule from '../client';
import { queryKeys } from '../query-keys';
import {
  useFindingVerdict,
  usePostExternalReview,
  usePostExternalReviewReply,
  usePostOwnReview,
  usePr,
} from './reviews';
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

describe('usePr', () => {
  it('stays disabled until a pr id is provided', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => usePr(undefined), {
      wrapper: createWrapper(queryClient),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('usePostOwnReview', () => {
  it('sends headSha, findingIds and approvalId only', async () => {
    const approvalId = '44444444-4444-4444-8444-444444444444';
    postMock.mockResolvedValue(
      ok({
        id: 'rev-1',
        prId: 1,
        headSha: 'abc123',
        status: 'complete',
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => usePostOwnReview(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      reviewId: 'rev-1',
      headSha: 'abc123',
      findingIds: ['55555555-5555-4555-8555-555555555555'],
      approvalId,
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({
      headSha: 'abc123',
      findingIds: ['55555555-5555-4555-8555-555555555555'],
    });
    expect(options?.approvalId).toBe(approvalId);
  });
});

describe('usePostExternalReview', () => {
  it('invalidates drafts after a stale head error', async () => {
    postMock.mockResolvedValue(
      err({
        status: 412,
        code: 'stale',
        title: 'Head moved',
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePostExternalReview(), {
      wrapper: createWrapper(queryClient),
    });
    const hash = 'sha256:' + 'd'.repeat(64);
    await expect(
      result.current.mutateAsync({
        id: 'ext-1',
        headSha: 'deadbeef',
        payloadHash: hash,
        approvalId: '66666666-6666-4666-8666-666666666666',
      }),
    ).rejects.toBeTruthy();
    expect(postMock).toHaveBeenCalledTimes(1);
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ headSha: 'deadbeef', payloadHash: hash });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.reviews.externalReview('ext-1'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.reviews.externalReviewDrafts('ext-1'),
    });
  });
});

describe('usePostExternalReviewReply', () => {
  it('posts headSha and payloadHash only and invalidates the review and follow-ups', async () => {
    postMock.mockResolvedValue(ok({ id: 'ext-1', prId: 1, headSha: 'abc123', status: 'complete' }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePostExternalReviewReply(), {
      wrapper: createWrapper(queryClient),
    });
    const hash = 'sha256:' + 'e'.repeat(64);
    const approvalId = '77777777-7777-4777-8777-777777777777';
    await result.current.mutateAsync({
      id: 'ext-1',
      draftId: 'draft-1',
      headSha: 'abc123',
      payloadHash: hash,
      approvalId,
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    const path = postMock.mock.calls[0]?.[0] as string;
    expect(path).toContain('ext-1');
    expect(path).toContain('draft-1');
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ headSha: 'abc123', payloadHash: hash });
    expect(options?.approvalId).toBe(approvalId);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.reviews.externalReview('ext-1'),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.reviews.externalReviewFollowUps('ext-1'),
    });
  });
});

describe('useFindingVerdict', () => {
  it('omits the review id from the posted body and invalidates the review', async () => {
    postMock.mockResolvedValue(ok({ id: 'f-1' }));
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useFindingVerdict(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      id: 'f-1',
      reviewId: 'rev-1',
      verdict: 'accepted',
      headSha: 'abc123',
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions | undefined;
    expect(options?.body).toEqual({ verdict: 'accepted', headSha: 'abc123' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.reviews.review('rev-1') });
  });
});
