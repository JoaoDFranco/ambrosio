// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ok } from '@ambrosio/kernel';

import type { ApiClient } from '../client';
import type * as clientModule from '../client';
import { queryKeys } from '../query-keys';
import { useMetrics, useReviewLearningCard } from './learning';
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

describe('useMetrics', () => {
  it('returns aggregate metrics without derived colleague fields', async () => {
    getMock.mockResolvedValue(
      ok({
        definitionOfReadyFirstTryShare: 0.5,
        reviewRoundsPerPr: 1.2,
        findingAcceptanceShare: 0.8,
        falsePositiveRatePerLens: {},
        claimsWithReferencesShare: 0.4,
        unitProposalAcceptanceRate: 0.6,
        staleUnitCount: 2,
        knowledgeGapsOpened: 1,
        knowledgeGapsClosed: 3,
      }),
    );
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useMetrics(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.definitionOfReadyFirstTryShare).toBe(0.5);
    expect(Object.keys(result.current.data ?? {})).not.toContain('colleagues');
  });
});

describe('useReviewLearningCard', () => {
  it('invalidates due cards after a review', async () => {
    postMock.mockResolvedValue(
      ok({
        id: '77777777-7777-4777-8777-777777777777',
        nextDueAt: '2026-01-02T00:00:00Z',
      }),
    );
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useReviewLearningCard(), {
      wrapper: createWrapper(queryClient),
    });
    await result.current.mutateAsync({
      id: '77777777-7777-4777-8777-777777777777',
      rating: 'good',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.learning.dueCards(),
    });
  });
});
