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
  useCalibration,
  useChangesets,
  useConfirmGoldenQuestion,
  useEvalRun,
  useGateChangeset,
  useGoldenQuestions,
  useJudgeMeasurements,
  useJudgeQueue,
  usePublishChangeset,
  useRecordJudgeLabel,
  useRevertChangeset,
  useStartEvalBaseline,
  useStartEvalRun,
} from './eval-v2';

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
const APPROVAL = '018f1234-5678-7890-abcd-ef1234567891';

afterEach(() => {
  getMock.mockReset();
  postMock.mockReset();
});

describe('changeset, evaluation and judge hooks', () => {
  it.each([
    ['changesets', () => useChangesets({ status: 'staged' }), '/changesets'],
    ['golden questions', () => useGoldenQuestions({ status: 'drafted' }), '/eval/golden'],
    ['judge queue', () => useJudgeQueue(), '/judges/queue'],
    ['judge measurements', () => useJudgeMeasurements(), '/judges/measurements'],
    ['calibration', () => useCalibration(), '/calibration'],
    ['evaluation run', () => useEvalRun(ID), `/eval/runs/${ID}`],
  ] as readonly (readonly [string, () => { isSuccess: boolean }, string])[])(
    'reads the %s route',
    async (_name, hook, path) => {
      getMock.mockResolvedValue(ok({ items: [], nextCursor: null, status: 'completed' }));
      const { result } = renderHook(hook, { wrapper });
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });
      expect(getMock.mock.calls[0]?.[0]).toBe(path);
    },
  );

  it('does not read an evaluation run without an id', () => {
    const { result } = renderHook(() => useEvalRun(undefined), { wrapper });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getMock).not.toHaveBeenCalled();
  });

  it('publishes with the approval id as the approval option and the reason in the body', async () => {
    postMock.mockResolvedValue(ok({ id: ID }));
    const { result } = renderHook(() => usePublishChangeset(), { wrapper });
    await result.current.mutateAsync({
      id: ID,
      request: { approvalId: APPROVAL, reason: 'known flaky question' },
    });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions;
    expect(postMock.mock.calls[0]?.[0]).toBe(`/changesets/${ID}/publish`);
    expect(options.approvalId).toBe(APPROVAL);
    expect(options.body).toMatchObject({ reason: 'known flaky question' });
  });

  it('publishes a passing changeset without an approval option', async () => {
    postMock.mockResolvedValue(ok({ id: ID }));
    const { result } = renderHook(() => usePublishChangeset(), { wrapper });
    await result.current.mutateAsync({ id: ID, request: {} });
    const options = postMock.mock.calls[0]?.[1] as ApiRequestOptions;
    expect(options.approvalId).toBeUndefined();
  });

  it('posts the gate route for the changeset id', async () => {
    postMock.mockResolvedValue(ok({ id: ID, outcome: 'pass', failingQuestions: [] }));
    const { result } = renderHook(() => useGateChangeset(), { wrapper });
    await result.current.mutateAsync(ID);
    expect(postMock.mock.calls[0]?.[0]).toBe(`/changesets/${ID}/gate`);
  });

  it('posts the revert route for the changeset id', async () => {
    postMock.mockResolvedValue(ok({ id: ID }));
    const { result } = renderHook(() => useRevertChangeset(), { wrapper });
    await result.current.mutateAsync(ID);
    expect(postMock.mock.calls[0]?.[0]).toBe(`/changesets/${ID}/revert`);
  });

  it('confirms a golden question with the update token', async () => {
    postMock.mockResolvedValue(ok({ id: ID }));
    const { result } = renderHook(() => useConfirmGoldenQuestion(), { wrapper });
    await result.current.mutateAsync({ id: ID, request: { updatedAt: '2026-01-01T00:00:00Z' } });
    expect(postMock.mock.calls[0]?.[0]).toBe(`/eval/golden/${ID}/confirm`);
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      updatedAt: '2026-01-01T00:00:00Z',
    });
  });

  it('starts baseline and gate runs on their routes', async () => {
    postMock.mockResolvedValue(ok({ id: ID, status: 'queued' }));
    const baseline = renderHook(() => useStartEvalBaseline(), { wrapper });
    await baseline.result.current.mutateAsync({});
    const run = renderHook(() => useStartEvalRun(), { wrapper });
    await run.result.current.mutateAsync({ kind: 'full' });
    expect(postMock.mock.calls.map((call) => call[0] as string)).toEqual([
      '/eval/baseline',
      '/eval/runs',
    ]);
  });

  it('records a judge label without any prediction field', async () => {
    postMock.mockResolvedValue(ok({ id: ID, recordedAt: '2026-01-01T00:00:00Z' }));
    const { result } = renderHook(() => useRecordJudgeLabel(), { wrapper });
    await result.current.mutateAsync({ itemId: ID, label: 'entailed' });
    expect((postMock.mock.calls[0]?.[1] as ApiRequestOptions).body).toEqual({
      itemId: ID,
      label: 'entailed',
    });
  });

  it('surfaces a 409 from publish as an ApiError without retrying', async () => {
    postMock.mockResolvedValue(err({ status: 409, code: 'conflict', title: 'Changed' }));
    const { result } = renderHook(() => usePublishChangeset(), { wrapper });
    await expect(result.current.mutateAsync({ id: ID, request: {} })).rejects.toMatchObject({
      status: 409,
    });
    expect(postMock).toHaveBeenCalledTimes(1);
  });
});
