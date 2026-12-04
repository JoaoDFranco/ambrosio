// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the Today landing page sections and live update announcements. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import type { EventEnvelope, PrSnapshot, ProposalResponse, RunResponse } from '@ambrosio/schemas';

import { TodayPage } from './today-page';

const { useRuns, usePrs, useProposals, useSettings, useDigests, useEventStream } = vi.hoisted(
  () => ({
    useRuns: vi.fn(),
    usePrs: vi.fn(),
    useProposals: vi.fn(),
    useSettings: vi.fn(),
    useDigests: vi.fn(),
    useEventStream: vi.fn(),
  }),
);

vi.mock('../../api/hooks/work', () => ({
  useRuns,
}));

vi.mock('../../api/hooks/reviews', () => ({
  usePrs,
}));

vi.mock('../../api/hooks/knowledge', () => ({
  useProposals,
}));

vi.mock('../../api/hooks/platform', () => ({
  useSettings,
  useEventStream,
}));

vi.mock('../../api/hooks/learning', () => ({
  useDigests,
}));

type InfiniteSuccess<T> = {
  readonly data: {
    readonly pages: ReadonlyArray<{
      readonly items: readonly T[];
      readonly nextCursor?: string | null;
    }>;
  };
  readonly isLoading: false;
  readonly isError: false;
  readonly error: null;
  readonly refetch: ReturnType<typeof vi.fn>;
  readonly isSuccess: true;
};

function infiniteSuccess<T>(items: readonly T[], nextCursor?: string | null): InfiniteSuccess<T> {
  return {
    data: { pages: [{ items, nextCursor }] },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isSuccess: true,
  };
}

const runningRun: RunResponse = {
  id: '11111111-1111-4111-8111-111111111111',
  workItemId: '22222222-2222-4222-8222-222222222222',
  planId: '33333333-3333-4333-8333-333333333333',
  workflowKey: 'workflow/implement',
  status: 'running',
  runner: 'cursor-sdk-local',
  repo: 'example/app',
  startedAt: '2026-01-01T10:00:00.000Z',
  completedAt: null,
  steps: [
    {
      id: 'step-implement',
      role: 'implement',
      kind: 'agent',
      blueprintKey: 'blueprint/coder',
      blueprintVersion: '1.0.0',
      blueprintHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      status: 'running',
    },
  ],
  gates: [],
};

const gateOnlyRun: RunResponse = {
  ...runningRun,
  id: '44444444-4444-4444-8444-444444444444',
  status: 'waiting_gate',
  steps: [
    {
      id: 'step-gate',
      role: 'verify',
      kind: 'deterministic',
      status: 'waiting_gate',
    },
  ],
  gates: [
    {
      id: 'gate-approve',
      status: 'pending',
      label: 'human_approval',
    },
  ],
};

const awaitingPr: PrSnapshot = {
  pr: {
    repo: 'example/app',
    number: 42,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    ci: { state: 'failing', failing: [{ name: 'ci', excerpt: 'failed' }] },
    unresolvedThreads: 1,
    ticketKeys: [],
    workItemExternalKey: null,
    title: 'Example change',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: false,
  },
  dependencies: [],
  blockedBy: ['waiting on checks'],
};

const openProposal: ProposalResponse = {
  id: '55555555-5555-4555-8555-555555555555',
  proposal: {
    kind: 'ku_create',
    target: 'topic/test',
    rationale: 'Fill a gap.',
    evidence: [{ kind: 'note', refs: ['n1'] }],
    status: 'open',
    dreamRunId: 'dream-1',
  },
};

const overnightDigest = {
  id: '66666666-6666-4666-8666-666666666666',
  kind: 'overnight' as const,
  period: '2026-01-01',
  createdAt: '2026-01-01T07:00:00.000Z',
  sections: [
    {
      key: 'dreamCycleResults' as const,
      items: [{ ref: '11111111-1111-4111-8111-111111111111', summary: 'Dream cycle finished.' }],
    },
  ],
};

function streamEvent(type: EventEnvelope['type']): EventEnvelope {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    type,
    aggregate: 'run',
    aggregateId: runningRun.id,
    occurredAt: '2026-01-01T12:00:01.000Z',
    actor: 'system',
    payload: {},
  };
}

function renderToday(queryClient?: QueryClient): QueryClient {
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TodayPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

function settingsSuccess(): void {
  useSettings.mockReturnValue({
    data: { values: { 'runs.reviewCapacityLimit': 3 } },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isSuccess: true,
  });
}

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  useEventStream.mockReturnValue({ events: [], status: 'open', lastEventId: undefined });
  settingsSuccess();
  vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('TodayPage', () => {
  it('renders runs, pending gates, PR rows, proposal count and digest content from mocked hooks', () => {
    useRuns.mockReturnValue(infiniteSuccess([runningRun, gateOnlyRun]));
    usePrs.mockReturnValue(infiniteSuccess([awaitingPr]));
    useProposals.mockReturnValue(infiniteSuccess([openProposal]));
    useDigests.mockReturnValue(infiniteSuccess([overnightDigest]));

    renderToday();

    const runRow = screen.getByTestId('today-run-11111111-1111-4111-8111-111111111111');
    const runLink = within(runRow).getByRole('link');
    expect(runLink).toHaveAttribute('href', '/runs/11111111-1111-4111-8111-111111111111');
    expect(runRow).toHaveTextContent('22222222');
    expect(runRow).toHaveTextContent('workflow/implement');
    expect(runRow).toHaveTextContent('implement');
    expect(runRow).toHaveTextContent('cursor-sdk-local');
    expect(runRow).toHaveTextContent('2 h');

    expect(screen.getByTestId('today-gate-gate-approve')).toHaveAttribute(
      'data-run-id',
      gateOnlyRun.id,
    );

    const prSection = screen.getByTestId('today-prs');
    const prRow = within(prSection).getByTestId('today-pr-example-app--42');
    expect(prRow).toHaveTextContent('example/app#42');
    expect(prRow).toHaveTextContent('CI failing');
    expect(prRow).toHaveTextContent('blocking: waiting on checks');
    expect(within(prRow).getByRole('link')).toHaveAttribute('href', '/prs');
    expect(within(prSection).queryByText(/cannot distinguish/i)).toBeNull();

    expect(screen.getByTestId('today-proposals')).toHaveTextContent('1 pending proposal');
    expect(screen.getByTestId('today-digest')).toHaveTextContent('Dream cycle finished.');
  });

  it('renders the external key, title, created age and agent badge for each PR row', () => {
    const agentPr: PrSnapshot = {
      ...awaitingPr,
      pr: {
        ...awaitingPr.pr,
        authoredByAgent: true,
        workItemExternalKey: 'TEAM-7',
        title: 'Add retry budget',
        createdAt: '2026-01-01T10:00:00.000Z',
      },
    };
    useRuns.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(
      infiniteSuccess([agentPr, { ...awaitingPr, pr: { ...awaitingPr.pr, number: 43 } }]),
    );
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    renderToday();

    const agentRow = screen.getByTestId('today-pr-example-app--42');
    expect(agentRow).toHaveTextContent('TEAM-7');
    expect(agentRow).toHaveTextContent('Add retry budget');
    expect(agentRow).toHaveTextContent('opened 2 h ago');
    expect(within(agentRow).getByText('agent PR')).toBeInTheDocument();
    const humanRow = screen.getByTestId('today-pr-example-app--43');
    expect(within(humanRow).queryByText('agent PR')).toBeNull();
    expect(humanRow).toHaveTextContent('Example change');
    expect(screen.getByTestId('today-capacity')).toHaveTextContent('1 of 3 agent PRs awaiting');
  });

  it('shows zero agent PRs against the limit without at-capacity when no PR awaits review', () => {
    useRuns.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(infiniteSuccess([]));

    renderToday();

    const capacity = screen.getByTestId('today-capacity');
    expect(capacity).toHaveTextContent('0 of 3 agent PRs awaiting your review');
    const meter = capacity.querySelector('meter');
    expect(meter).toHaveAttribute('data-state', 'known');
    expect(meter).toHaveAttribute('aria-valuemax', '3');
    expect(meter).toHaveAttribute('aria-valuenow', '0');
    expect(
      within(capacity).queryByText(/At capacity: new implementation runs are paused/),
    ).toBeNull();
  });

  it('shows role=alert with Retry in the PR and capacity sections when the PR query fails', async () => {
    const user = userEvent.setup();
    const refetchPrs = vi.fn();
    useRuns.mockReturnValue(infiniteSuccess([runningRun]));
    usePrs.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { status: 500, code: 'server_error', title: 'PR list failed' },
      refetch: refetchPrs,
      isSuccess: false,
    });
    useProposals.mockReturnValue(infiniteSuccess([openProposal]));
    useDigests.mockReturnValue(infiniteSuccess([overnightDigest]));

    renderToday();

    const prSection = screen.getByTestId('today-prs');
    expect(within(prSection).getByRole('alert')).toHaveTextContent('PR list failed');
    await user.click(within(prSection).getByRole('button', { name: 'Retry' }));
    expect(refetchPrs).toHaveBeenCalledTimes(1);

    const capacitySection = screen.getByTestId('today-capacity');
    expect(within(capacitySection).queryByRole('alert')).toBeNull();
    expect(within(capacitySection).getByText('Unknown')).toBeInTheDocument();

    expect(
      screen.getByTestId('today-run-11111111-1111-4111-8111-111111111111'),
    ).toBeInTheDocument();
    expect(within(screen.getByTestId('today-proposals')).queryByRole('alert')).toBeNull();
    expect(within(screen.getByTestId('today-digest')).queryByRole('alert')).toBeNull();
  });

  it('shows role=alert with Retry in runs and gates when the runs query fails', async () => {
    const user = userEvent.setup();
    const refetchRuns = vi.fn();
    useRuns.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { status: 500, code: 'server_error', title: 'Runs list failed' },
      refetch: refetchRuns,
      isSuccess: false,
    });
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    renderToday();

    for (const testId of ['today-runs', 'today-gates'] as const) {
      const section = screen.getByTestId(testId);
      expect(within(section).getByRole('alert')).toHaveTextContent('Runs list failed');
      await user.click(within(section).getByRole('button', { name: 'Retry' }));
    }
    expect(refetchRuns).toHaveBeenCalled();
  });

  it('has no approve, request-changes or merge control and empty sections show EmptyState', () => {
    useRuns.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    renderToday();

    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /request changes/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /merge/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /approve/i })).toBeNull();
    expect(screen.getByText('No runs under sail')).toBeInTheDocument();
    expect(screen.getByText('Review inbox clear')).toBeInTheDocument();
    expect(screen.getByText('No overnight digest yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '0 pending proposals' })).toHaveAttribute(
      'href',
      '/brain/proposals',
    );
  });

  it('announces a burst of stream events once per throttle window', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();

    useRuns.mockReturnValue(infiniteSuccess([runningRun]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useEventStream.mockReturnValue({
      events: [streamEvent('gate.requested'), streamEvent('pr.synced')],
      status: 'open',
      lastEventId: undefined,
    });

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TodayPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(liveRegion).toHaveTextContent('Today dashboard updated (1).');

    useEventStream.mockReturnValue({
      events: [streamEvent('gate.requested'), streamEvent('pr.synced'), streamEvent('run.started')],
      status: 'open',
      lastEventId: undefined,
    });
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TodayPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(liveRegion).toHaveTextContent('Today dashboard updated (1).');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(liveRegion).toHaveTextContent('Today dashboard updated (2).');
  });

  it('hides the live dot when prefers-reduced-motion is set', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    useRuns.mockReturnValue(infiniteSuccess([runningRun]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    renderToday();

    expect(document.querySelector('.live-dot')).toBeNull();
  });

  it('labels every section with its heading id', () => {
    useRuns.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    renderToday();

    const pairs: ReadonlyArray<{ section: string; heading: string }> = [
      { section: 'today-runs', heading: 'today-runs-heading' },
      { section: 'today-gates', heading: 'today-gates-heading' },
      { section: 'today-prs', heading: 'today-prs-heading' },
      { section: 'today-proposals', heading: 'today-proposals-heading' },
      { section: 'today-capacity', heading: 'today-capacity-heading' },
      { section: 'today-digest', heading: 'today-digest-heading' },
    ];
    for (const { section, heading } of pairs) {
      const node = screen.getByTestId(section);
      expect(node).toHaveAttribute('aria-labelledby', heading);
      expect(document.getElementById(heading)).toHaveTextContent(
        node.querySelector('h2')?.textContent ?? '',
      );
    }
  });

  it('does not render raw HTML from digest markdown and shows untyped digest refs without run links', () => {
    useRuns.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(
      infiniteSuccess([
        {
          ...overnightDigest,
          sections: [
            {
              key: 'dreamCycleResults' as const,
              items: [
                {
                  ref: '11111111-1111-4111-8111-111111111111',
                  summary: '<script>alert(1)</script> Dream done.',
                },
              ],
            },
          ],
        },
      ]),
    );

    renderToday();

    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByRole('link', { name: /Open run/i })).toBeNull();
    expect(
      screen.getByText(/Unresolved: 11111111-1111-4111-8111-111111111111/),
    ).toBeInTheDocument();
  });

  it('picks the overnight digest with the latest createdAt', () => {
    useRuns.mockReturnValue(infiniteSuccess([]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(
      infiniteSuccess([
        {
          ...overnightDigest,
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          createdAt: '2026-01-01T06:00:00.000Z',
          sections: [
            {
              key: 'dreamCycleResults' as const,
              items: [{ ref: 'older', summary: 'Older digest headline.' }],
            },
          ],
        },
        {
          ...overnightDigest,
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          createdAt: '2026-01-01T08:00:00.000Z',
          sections: [
            {
              key: 'dreamCycleResults' as const,
              items: [{ ref: 'newer', summary: 'Newest digest headline.' }],
            },
          ],
        },
      ]),
    );

    renderToday();

    expect(screen.getByTestId('today-digest')).toHaveTextContent('Newest digest headline.');
    expect(screen.queryByText('Older digest headline.')).toBeNull();
  });

  it('schedules elapsed refresh ticks while runs are in progress', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    useRuns.mockReturnValue(infiniteSuccess([runningRun]));
    usePrs.mockReturnValue(infiniteSuccess([]));
    useProposals.mockReturnValue(infiniteSuccess([]));
    useDigests.mockReturnValue(infiniteSuccess([]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TodayPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1_000);
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });
});
