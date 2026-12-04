// SPDX-License-Identifier: Apache-2.0
import type {
  IntakeRunResponse,
  RunResponse,
  SettingsResponse,
  WorkItemResponse,
} from '@ambrosio/schemas';
import { WORK_ITEM_STATUSES } from '@ambrosio/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';

import { QUEUE_COLUMN_ORDER, QueuePage } from './queue-page';

const hooks = vi.hoisted(() => ({
  useWorkItems: vi.fn(),
  useRuns: vi.fn(),
  usePrs: vi.fn(),
  useSettings: vi.fn(),
  useStartIntake: vi.fn(),
  useStartRun: vi.fn(),
}));

vi.mock('../../api/hooks/work', () => ({
  useWorkItems: hooks.useWorkItems,
  useRuns: hooks.useRuns,
  useStartIntake: hooks.useStartIntake,
  useStartRun: hooks.useStartRun,
}));

vi.mock('../../api/hooks/reviews', () => ({
  usePrs: hooks.usePrs,
}));

vi.mock('../../api/hooks/platform', () => ({
  useSettings: hooks.useSettings,
}));

const derivations = vi.hoisted(() => ({
  agentPrsAwaitingReview: vi.fn((): number | null => null),
}));

vi.mock('../today/today-derivations', async () => {
  const actual = await vi.importActual('../today/today-derivations');
  return {
    ...actual,
    agentPrsAwaitingReview: derivations.agentPrsAwaitingReview,
  };
});

const WORK_ID = '11111111-1111-4111-8111-111111111111';
const INTAKE_ID = '33333333-3333-4333-8333-333333333333';
const PLAN_ID = '66666666-6666-4666-8666-666666666666';
const RUN_ID = '77777777-7777-4777-8777-777777777777';

function infiniteSuccess<T>(items: readonly T[], overrides: Record<string, unknown> = {}) {
  return {
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isSuccess: true,
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    ...overrides,
  };
}

const baseRunningRun: RunResponse = {
  id: 'a1111111-1111-4111-8111-111111111111',
  workItemId: 'a2222222-2222-4222-8222-222222222222',
  planId: 'a3333333-3333-4333-8333-333333333333',
  workflowKey: 'workflow/implement',
  status: 'running',
  runner: 'cursor-sdk-local',
  repo: 'acme/widget',
  startedAt: '2026-01-01T10:00:00.000Z',
  completedAt: null,
  steps: [],
  gates: [],
};

const settingsOk: SettingsResponse = {
  values: {
    'runs.maxConcurrent': 2,
    'runs.maxConcurrentPerRepo': 1,
    'runs.reviewCapacityLimit': 3,
  },
};

const intakeItem: WorkItemResponse = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Intake task',
  origin: 'imported',
  importedVia: 'key',
  status: 'intake',
  intakeSubstate: 'waiting_for_me',
  ticketKey: 'PROJ-3',
  activeIntakeRunId: INTAKE_ID,
  createdAt: '2026-01-01T12:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

const inboxItem: WorkItemResponse = {
  id: WORK_ID,
  title: 'Inbox task',
  origin: 'imported',
  importedVia: 'key',
  status: 'inbox',
  ticketKey: 'PROJ-1',
  createdAt: '2026-01-01T12:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

const plannedItem: WorkItemResponse = {
  id: '44444444-4444-4444-8444-444444444444',
  title: 'Planned task',
  origin: 'studio',
  importedVia: null,
  status: 'planned',
  ticketKey: 'DEMO-4',
  activePlanId: PLAN_ID,
  createdAt: '2026-01-01T12:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

function LocationProbe(): React.JSX.Element {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <QueuePage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  derivations.agentPrsAwaitingReview.mockReturnValue(null);
  hooks.useWorkItems.mockReturnValue(infiniteSuccess([inboxItem, intakeItem, plannedItem]));
  hooks.useRuns.mockReturnValue(infiniteSuccess<RunResponse>([]));
  hooks.usePrs.mockReturnValue(infiniteSuccess([]));
  hooks.useSettings.mockReturnValue({
    data: settingsOk,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  });
  hooks.useStartIntake.mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  });
  hooks.useStartRun.mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('QueuePage columns', () => {
  it('matches the nine lifecycle statuses and renders regions in DOM order', () => {
    expect(QUEUE_COLUMN_ORDER).toEqual([...WORK_ITEM_STATUSES]);
    renderPage();
    const regions = screen
      .getAllByRole('region')
      .filter((node) => node.getAttribute('data-testid')?.startsWith('queue-column-') === true);
    const domOrder = regions.map((node) =>
      node.getAttribute('data-testid')?.replace('queue-column-', ''),
    );
    expect(domOrder).toEqual([...QUEUE_COLUMN_ORDER]);
  });

  it('labels intake without a sub-state as unknown', () => {
    const missingSubstate: WorkItemResponse = {
      ...intakeItem,
      id: 'f1000000-0000-4000-8000-000000000001',
      intakeSubstate: undefined,
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([missingSubstate]));
    renderPage();
    const intakeColumn = screen.getByTestId('queue-column-intake');
    expect(within(intakeColumn).getByText(/sub-state unknown/i)).toBeInTheDocument();
  });

  it('labels all four intake substates when present', () => {
    const substates: WorkItemResponse[] = [
      {
        ...intakeItem,
        id: 'a1000000-0000-4000-8000-000000000001',
        intakeSubstate: 'gathering',
        ticketKey: 'PROJ-10',
      },
      {
        ...intakeItem,
        id: 'a2000000-0000-4000-8000-000000000002',
        intakeSubstate: 'waiting_for_me',
        ticketKey: 'PROJ-11',
      },
      {
        ...intakeItem,
        id: 'a3000000-0000-4000-8000-000000000003',
        intakeSubstate: 'waiting_for_others',
        ticketKey: 'PROJ-12',
      },
      {
        ...intakeItem,
        id: 'a4000000-0000-4000-8000-000000000004',
        intakeSubstate: 'confirmed',
        ticketKey: 'PROJ-13',
      },
    ];
    hooks.useWorkItems.mockReturnValue(infiniteSuccess(substates));
    renderPage();
    const intakeColumn = screen.getByTestId('queue-column-intake');
    expect(within(intakeColumn).getByText(/Gathering/i)).toBeInTheDocument();
    expect(within(intakeColumn).getByText(/Waiting for me/i)).toBeInTheDocument();
    expect(within(intakeColumn).getByText(/Waiting for others/i)).toBeInTheDocument();
    expect(within(intakeColumn).getByText(/Confirmed/i)).toBeInTheDocument();
  });
});

describe('QueuePage card fields', () => {
  const studioInbox: WorkItemResponse = {
    id: 'b1000000-0000-4000-8000-000000000001',
    title: 'Studio inbox',
    origin: 'studio',
    importedVia: null,
    status: 'inbox',
    ticketKey: 'DEMO-1',
    flavourKey: 'demo/story',
    repo: 'acme/widget',
    priority: 'high',
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    assignedWorkflow: { source: 'flavour_default', key: 'feature-task' },
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };
  const importedReady: WorkItemResponse = {
    id: 'b2000000-0000-4000-8000-000000000002',
    title: 'Imported ready',
    origin: 'imported',
    importedVia: 'key',
    status: 'ready',
    ticketKey: 'PROJ-42',
    flavourKey: 'demo/task',
    repo: 'acme/api',
    priority: 'medium',
    readiness: { definitionOfReady: 'fails', missing: ['criteria'], blocking: [] },
    assignedWorkflow: { source: 'intake_recommendation', key: 'feature-task' },
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };
  const importedPendingDossier: WorkItemResponse = {
    id: 'b3000000-0000-4000-8000-000000000003',
    title: 'Imported pending dossier',
    origin: 'imported',
    importedVia: 'query',
    status: 'inbox',
    ticketKey: 'PROJ-43',
    flavourKey: 'demo/task',
    repo: 'acme/api',
    priority: 'low',
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };
  const localReady: WorkItemResponse = {
    id: 'b4000000-0000-4000-8000-000000000004',
    title: 'Local ready',
    origin: 'local',
    importedVia: null,
    status: 'ready',
    flavourKey: 'demo/local',
    repo: 'acme/local',
    priority: 'none',
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };

  it('shows keys, metadata, readiness and workflow captions for each origin', () => {
    hooks.useWorkItems.mockReturnValue(
      infiniteSuccess([studioInbox, importedReady, importedPendingDossier, localReady]),
    );
    renderPage();

    const studioCard = screen.getByTestId(`work-card-${studioInbox.id}`);
    expect(within(studioCard).getByText('DEMO-1')).toBeInTheDocument();
    expect(within(studioCard).getByText('demo/story')).toBeInTheDocument();
    expect(within(studioCard).getByText('acme/widget')).toBeInTheDocument();
    expect(within(studioCard).getByText('high')).toBeInTheDocument();
    expect(within(studioCard).getByTestId('readiness-report')).toHaveTextContent('DoR: pass');
    expect(
      within(studioCard).getByText('Flavour default workflow: feature-task'),
    ).toBeInTheDocument();

    const importedCard = screen.getByTestId(`work-card-${importedReady.id}`);
    expect(within(importedCard).getByText('PROJ-42')).toBeInTheDocument();
    expect(within(importedCard).getByTestId('readiness-report')).toHaveTextContent('DoR: fail');
    expect(within(importedCard).getByText('Intake recommended: feature-task')).toBeInTheDocument();

    const pendingCard = screen.getByTestId(`work-card-${importedPendingDossier.id}`);
    expect(
      within(pendingCard).getByText('Intake recommended work kind (pending dossier)'),
    ).toBeInTheDocument();

    const localCard = screen.getByTestId(`work-card-${localReady.id}`);
    expect(
      within(localCard).getByText('local', { selector: '.work-card-key' }),
    ).toBeInTheDocument();
    expect(within(localCard).getByText('Workflow').nextElementSibling).toHaveTextContent('—');
  });
});

describe('QueuePage implement', () => {
  it.each([
    ['studio', 'inbox' as const, 'c1000000-0000-4000-8000-000000000001', 'studio' as const],
    ['imported', 'inbox' as const, 'c2000000-0000-4000-8000-000000000002', 'imported' as const],
    ['local', 'ready' as const, 'c3000000-0000-4000-8000-000000000003', 'local' as const],
  ])('shows Implement on %s %s cards', (_label, status, id, origin) => {
    const item: WorkItemResponse = {
      ...inboxItem,
      id,
      status,
      origin,
      importedVia: origin === 'local' || origin === 'studio' ? null : 'key',
      ticketKey: origin === 'local' ? undefined : 'PROJ-99',
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([item]));
    renderPage();
    expect(screen.getByTestId(`implement-button-${id}`)).toBeInTheDocument();
  });

  it('omits Implement on planned, running and in_review cards', () => {
    const running: WorkItemResponse = {
      ...plannedItem,
      id: 'c4000000-0000-4000-8000-000000000004',
      status: 'running',
      activePlanId: undefined,
      activeRunId: RUN_ID,
    };
    const inReview: WorkItemResponse = {
      ...plannedItem,
      id: 'c5000000-0000-4000-8000-000000000005',
      status: 'in_review',
      activePlanId: undefined,
      activeRunId: RUN_ID,
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([plannedItem, running, inReview]));
    renderPage();
    expect(screen.queryByTestId(`implement-button-${plannedItem.id}`)).toBeNull();
    expect(screen.queryByTestId(`implement-button-${running.id}`)).toBeNull();
    expect(screen.queryByTestId(`implement-button-${inReview.id}`)).toBeNull();
  });

  it('disables every Implement control while an intake start is pending', () => {
    hooks.useStartIntake.mockReturnValue({
      mutate: vi.fn(),
      isPending: true,
    });
    const ready: WorkItemResponse = {
      ...inboxItem,
      id: 'e1000000-0000-4000-8000-000000000001',
      status: 'ready',
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([inboxItem, ready]));
    renderPage();
    expect(screen.getByTestId(`implement-button-${WORK_ID}`)).toBeDisabled();
    expect(screen.getByTestId(`implement-button-${ready.id}`)).toBeDisabled();
  });

  it('never wires the run-start hook or offers a start-run control', async () => {
    const user = userEvent.setup();
    hooks.useStartIntake.mockReturnValue({
      mutate: vi.fn((_vars, options?: { onSuccess?: (value: IntakeRunResponse) => void }) => {
        options?.onSuccess?.({
          id: INTAKE_ID,
          workItemId: WORK_ID,
          depth: 'standard',
          depthReasons: [],
          budget: { minutes: 15, researchers: 2 },
          spent: { minutes: 0, researchers: 0 },
          dossier: null,
          dossierHash: null,
          stale: false,
          questions: [],
          sources: [],
        });
      }),
      isPending: false,
    });
    renderPage();
    expect(hooks.useStartRun).not.toHaveBeenCalled();
    await user.click(screen.getByTestId(`implement-button-${WORK_ID}`));
    expect(hooks.useStartRun).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /start run/i })).toBeNull();
  });

  it('starts intake from inbox and navigates to /intake/:id without starting a run', async () => {
    const user = userEvent.setup();
    const intakeRun: IntakeRunResponse = {
      id: INTAKE_ID,
      workItemId: WORK_ID,
      depth: 'standard',
      depthReasons: [],
      budget: { minutes: 15, researchers: 2 },
      spent: { minutes: 0, researchers: 0 },
      dossier: null,
      dossierHash: null,
      stale: false,
      questions: [],
      sources: [],
    };
    const mutate = vi.fn((_vars, options?: { onSuccess?: (value: IntakeRunResponse) => void }) => {
      options?.onSuccess?.(intakeRun);
    });
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`implement-button-${WORK_ID}`));
    expect(mutate).toHaveBeenCalledWith({ workItemId: WORK_ID }, expect.anything());
    expect(hooks.useStartRun).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent(`/intake/${INTAKE_ID}`);
  });

  it('does not nest buttons inside the work card', () => {
    renderPage();
    const card = screen.getByTestId(`work-card-${WORK_ID}`);
    expect(card.tagName).toBe('ARTICLE');
    expect(within(card).queryByRole('button', { name: 'Implement' })).toBeInTheDocument();
    expect(card.querySelector('button button')).toBeNull();
  });
});

describe('QueuePage keyboard', () => {
  it('moves focus between work cards with arrow keys', async () => {
    renderPage();
    const first = screen.getByTestId(`work-card-${WORK_ID}`);
    first.focus();
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    const second = screen.getByTestId(`work-card-${intakeItem.id}`);
    await waitFor(() => expect(document.activeElement).toBe(second));
  });

  it('opens the card destination on Enter without calling start intake', async () => {
    const mutate = vi.fn();
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    const plannedCard = screen.getByTestId(`work-card-${plannedItem.id}`);
    plannedCard.focus();
    fireEvent.keyDown(plannedCard, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/plans/${PLAN_ID}`),
    );
    expect(mutate).not.toHaveBeenCalled();
  });

  it('moves focus to Implement when Enter is pressed on an inbox card', async () => {
    const mutate = vi.fn();
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    const inboxCard = screen.getByTestId(`work-card-${WORK_ID}`);
    inboxCard.focus();
    fireEvent.keyDown(inboxCard, { key: 'Enter' });
    const implementButton = screen.getByTestId(`implement-button-${WORK_ID}`);
    await waitFor(() => expect(document.activeElement).toBe(implementButton));
    expect(mutate).not.toHaveBeenCalled();
  });

  it('opens the active run when Enter is pressed on a running card', async () => {
    const running: WorkItemResponse = {
      ...plannedItem,
      id: 'd1000000-0000-4000-8000-000000000001',
      status: 'running',
      activePlanId: undefined,
      activeIntakeRunId: INTAKE_ID,
      activeRunId: RUN_ID,
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([running]));
    renderPage();
    const card = screen.getByTestId(`work-card-${running.id}`);
    card.focus();
    fireEvent.keyDown(card, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/runs/${RUN_ID}`),
    );
  });

  it('activates Implement when Enter is pressed on the focused Implement button', async () => {
    const user = userEvent.setup();
    const mutate = vi.fn();
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    const button = screen.getByTestId(`implement-button-${WORK_ID}`);
    button.focus();
    await user.keyboard('{Enter}');
    expect(mutate).toHaveBeenCalledWith({ workItemId: WORK_ID }, expect.anything());
  });
});

describe('QueuePage capacity', () => {
  it('shows running counts, per-repo limits and review capacity from settings', () => {
    const runs: RunResponse[] = [
      baseRunningRun,
      { ...baseRunningRun, id: 'b1111111-1111-4111-8111-111111111111', repo: 'acme/api' },
      {
        ...baseRunningRun,
        id: 'c1111111-1111-4111-8111-111111111111',
        status: 'succeeded',
        repo: 'acme/done',
      },
      {
        ...baseRunningRun,
        id: 'd1111111-1111-4111-8111-111111111111',
        repo: undefined,
      },
    ];
    hooks.useRuns.mockReturnValue(infiniteSuccess(runs));
    derivations.agentPrsAwaitingReview.mockReturnValue(1);
    renderPage();
    const bar = screen.getByTestId('capacity-bar');
    expect(within(bar).getByText(/Running runs: 3 \/ 2/)).toBeInTheDocument();
    expect(within(bar).getByText(/Per repository limit: 1 concurrent/)).toBeInTheDocument();
    expect(within(bar).getByText(/acme\/widget: 1 \/ 1/)).toBeInTheDocument();
    expect(within(bar).getByText(/acme\/api: 1 \/ 1/)).toBeInTheDocument();
    expect(within(bar).getByText(/Runs without a repository: 1/)).toBeInTheDocument();
    expect(within(bar).getByText(/Agent PRs awaiting review: 1 \/ 3/)).toBeInTheDocument();
  });

  it('uses default limits when settings omit the capacity keys', () => {
    hooks.useSettings.mockReturnValue({
      data: { values: {} },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    const bar = screen.getByTestId('capacity-bar');
    expect(within(bar).getByText(/Running runs: 0 \/ 2/)).toBeInTheDocument();
    expect(within(bar).getByText(/Per repository limit: 1 concurrent/)).toBeInTheDocument();
    expect(within(bar).getByText(/Agent PRs awaiting review: unknown/)).toBeInTheDocument();
  });

  it('shows unknown running counts while more run pages are loading', () => {
    hooks.useRuns.mockReturnValue(
      infiniteSuccess([baseRunningRun], {
        hasNextPage: true,
        data: { pages: [{ items: [baseRunningRun], nextCursor: 'more' }] },
      }),
    );
    renderPage();
    const bar = screen.getByTestId('capacity-bar');
    expect(within(bar).getByText(/Running runs: unknown/)).toBeInTheDocument();
    expect(within(bar).getByText(/acme\/widget: unknown/)).toBeInTheDocument();
  });

  it('shows review-capacity hold at the limit while Implement stays enabled', () => {
    derivations.agentPrsAwaitingReview.mockReturnValue(3);
    const readyItem: WorkItemResponse = {
      ...inboxItem,
      id: '55555555-5555-4555-8555-555555555555',
      status: 'ready',
      ticketKey: 'PROJ-5',
    };
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([readyItem, plannedItem]));
    renderPage();
    const plannedCard = screen.getByTestId(`work-card-${plannedItem.id}`);
    expect(
      within(plannedCard).getByText('new implementation runs held: review capacity'),
    ).toBeInTheDocument();
    expect(screen.getByTestId(`implement-button-${readyItem.id}`)).toBeEnabled();
  });

  it('does not show the hold when the count is one below the limit', () => {
    derivations.agentPrsAwaitingReview.mockReturnValue(2);
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([plannedItem]));
    renderPage();
    const plannedCard = screen.getByTestId(`work-card-${plannedItem.id}`);
    expect(
      within(plannedCard).queryByText('new implementation runs held: review capacity'),
    ).toBeNull();
  });

  it('does not show the hold when settings are unavailable', () => {
    derivations.agentPrsAwaitingReview.mockReturnValue(3);
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([plannedItem]));
    hooks.useSettings.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    const plannedCard = screen.getByTestId(`work-card-${plannedItem.id}`);
    expect(
      within(plannedCard).queryByText('new implementation runs held: review capacity'),
    ).toBeNull();
    expect(within(plannedCard).getByText(/review capacity: unknown/i)).toBeInTheDocument();
  });

  it('shows review capacity unknown on planned items when the agent count is unavailable', () => {
    derivations.agentPrsAwaitingReview.mockReturnValue(null);
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([plannedItem]));
    renderPage();
    const plannedCard = screen.getByTestId(`work-card-${plannedItem.id}`);
    expect(within(plannedCard).getByText(/review capacity: unknown/i)).toBeInTheDocument();
    expect(
      within(plannedCard).queryByText('new implementation runs held: review capacity'),
    ).toBeNull();
    expect(
      screen.getByText(
        /Review-capacity hold cannot be evaluated until agent PR counts are available/i,
      ),
    ).toBeInTheDocument();
  });

  it('displays a server precondition_failed message from intake', async () => {
    const mutate = vi.fn((_vars, options?: { onError?: (error: unknown) => void }) => {
      options?.onError?.({
        status: 412,
        code: 'precondition_failed',
        title: 'precondition_failed',
        detail: 'Review capacity is full.',
      });
    });
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    fireEvent.click(screen.getByTestId(`implement-button-${WORK_ID}`));
    await waitFor(() =>
      expect(screen.getByTestId('queue-operation-error')).toHaveTextContent(
        'Review capacity is full.',
      ),
    );
  });

  it('shows a rate_limited message from intake', async () => {
    const mutate = vi.fn((_vars, options?: { onError?: (error: unknown) => void }) => {
      options?.onError?.({
        status: 429,
        code: 'rate_limited',
        title: 'rate_limited',
        detail: 'Too many requests.',
      });
    });
    hooks.useStartIntake.mockReturnValue({ mutate, isPending: false });
    renderPage();
    fireEvent.click(screen.getByTestId(`implement-button-${WORK_ID}`));
    await waitFor(() =>
      expect(screen.getByTestId('queue-operation-error')).toHaveTextContent('Too many requests.'),
    );
  });
});

describe('QueuePage loading and errors', () => {
  it('shows the loading skeleton only while work items load', () => {
    hooks.useWorkItems.mockReturnValue({
      ...infiniteSuccess([]),
      isLoading: true,
    });
    hooks.useRuns.mockReturnValue({
      ...infiniteSuccess<RunResponse>([]),
      isLoading: true,
    });
    renderPage();
    expect(screen.getByTestId('queue-loading')).toBeInTheDocument();
  });

  it('renders the board while runs and settings are still loading', () => {
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([inboxItem]));
    hooks.useRuns.mockReturnValue({
      ...infiniteSuccess<RunResponse>([]),
      isLoading: true,
    });
    hooks.usePrs.mockReturnValue({
      ...infiniteSuccess([]),
      isLoading: true,
    });
    hooks.useSettings.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    expect(screen.queryByTestId('queue-loading')).toBeNull();
    expect(screen.getByTestId(`work-card-${WORK_ID}`)).toBeInTheDocument();
  });

  it('shows queue-error with retry', async () => {
    const refetch = vi.fn();
    hooks.useWorkItems.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { title: 'Failed to load work items', code: 'unavailable', status: 503 },
      refetch,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('queue-error')).toHaveTextContent('Failed to load work items');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('shows the empty queue state', () => {
    hooks.useWorkItems.mockReturnValue(infiniteSuccess([]));
    renderPage();
    expect(screen.getByTestId('queue-empty')).toBeInTheDocument();
  });

  it('fetches the next work-items page when more results exist', async () => {
    const fetchNextPage = vi.fn();
    hooks.useWorkItems.mockReturnValue(
      infiniteSuccess([inboxItem], {
        hasNextPage: true,
        data: { pages: [{ items: [inboxItem], nextCursor: 'cursor-1' }] },
        fetchNextPage,
      }),
    );
    renderPage();
    await waitFor(() => expect(fetchNextPage).toHaveBeenCalled());
    expect(screen.getByTestId('queue-items-loading')).toBeInTheDocument();
  });

  it('does not retry work-item pagination after a fetch-next-page error', async () => {
    const fetchNextPage = vi.fn();
    hooks.useWorkItems.mockReturnValue(
      infiniteSuccess([inboxItem], {
        hasNextPage: true,
        isFetchNextPageError: true,
        fetchNextPage,
      }),
    );
    renderPage();
    await waitFor(() => expect(fetchNextPage).not.toHaveBeenCalled());
  });

  it('fetches the next runs page while more history exists', async () => {
    const fetchNextPage = vi.fn();
    hooks.useRuns.mockReturnValue(
      infiniteSuccess([baseRunningRun], {
        hasNextPage: true,
        fetchNextPage,
      }),
    );
    renderPage();
    await waitFor(() => expect(fetchNextPage).toHaveBeenCalled());
  });
});
