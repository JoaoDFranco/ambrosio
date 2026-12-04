// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the Ticket Studio screen. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { hashPayload } from '@ambrosio/kernel';
import type {
  InterviewTicketDraftRequest,
  TicketDraftListResponse,
  TicketDraftResponse,
  TicketPreviewResponse,
  TicketValidationResponse,
} from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';

import {
  PublishDialog,
  buildPublishConfirmView,
  buildPublishPlacementBody,
  publishApprovalPayloadHash,
  readPublishPreviewMeta,
  reconcilePublishResultWithDraft,
  treePlacementComplete,
  type IterationChoiceState,
  type TreePlacementInput,
} from './publish-dialog';
import { FlavourPicker } from './flavour-picker';
import { InterviewPanel } from './interview-panel';
import { isValidationReady } from './validation-report';
import { TicketsPage, chipReferenceFromCitation } from './tickets-page';

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const previewPayload = {
  boardResolution: {
    kind: 'use' as const,
    boardId: '12',
    boardName: 'Demo board',
    boardType: 'scrum',
  },
  flavour: { tracker: { iteration: { allowBacklog: false } } },
  boardFilterMismatch: null,
};
const PAYLOAD_HASH = hashPayload(previewPayload);
const CREATE_APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const SECOND_DRAFT_ID = '44444444-4444-4444-8444-444444444444';

function defaultTreePlacement(
  iterationChoice: IterationChoiceState = { kind: 'unset' },
): TreePlacementInput {
  return {
    rootDraftId: DRAFT_ID,
    childDraftIds: [],
    applyToAll: true,
    rootChoice: iterationChoice,
    perTicketChoices: {},
  };
}

const hooks = vi.hoisted(() => ({
  useTicketDrafts: vi.fn(),
  useFlavours: vi.fn(),
  useCreateTicketDraft: vi.fn(),
  useTicketDraft: vi.fn(),
  useTicketPreview: vi.fn(),
  useValidateTicketDraft: vi.fn(),
  usePublishTicketDraft: vi.fn(),
  useProposeDescriptionUpdate: vi.fn(),
  useTicketTreeMembers: vi.fn(),
  useTicketTreeValidations: vi.fn(),
  useTicketInterview: vi.fn(),
  useTicketBoards: vi.fn(),
  useTicketIterations: vi.fn(),
  useTicketProvider: vi.fn(),
  useToggles: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/tickets', () => ({
  useTicketDrafts: hooks.useTicketDrafts,
  useFlavours: hooks.useFlavours,
  useCreateTicketDraft: hooks.useCreateTicketDraft,
  useTicketDraft: hooks.useTicketDraft,
  useTicketPreview: hooks.useTicketPreview,
  useValidateTicketDraft: hooks.useValidateTicketDraft,
  usePublishTicketDraft: hooks.usePublishTicketDraft,
  useProposeDescriptionUpdate: hooks.useProposeDescriptionUpdate,
  useTicketTreeMembers: hooks.useTicketTreeMembers,
  useTicketTreeValidations: hooks.useTicketTreeValidations,
  useTicketInterview: hooks.useTicketInterview,
  useTicketBoards: hooks.useTicketBoards,
  useTicketIterations: hooks.useTicketIterations,
  useTicketProvider: hooks.useTicketProvider,
}));

vi.mock('../../api/hooks/platform', () => ({
  useToggles: hooks.useToggles,
  useCreateApproval: hooks.useCreateApproval,
}));

type InfiniteSuccess<T> = {
  readonly data: { readonly pages: ReadonlyArray<{ readonly items: readonly T[] }> };
  readonly isLoading: false;
  readonly isError: false;
  readonly error: null;
  readonly refetch: ReturnType<typeof vi.fn>;
  readonly isSuccess: true;
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
  readonly fetchNextPage: ReturnType<typeof vi.fn>;
};

function infiniteDrafts(
  items: TicketDraftListResponse['items'],
): InfiniteSuccess<TicketDraftListResponse['items'][number]> {
  return {
    data: { pages: [{ items }] },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isSuccess: true,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  };
}

function sprintOptionId(sprintId: string, draftId?: string): string {
  return draftId !== undefined
    ? `sprint-option-${draftId}-${sprintId}`
    : `sprint-option-${sprintId}`;
}

const draftSummary: TicketDraftListResponse['items'][number] = {
  id: DRAFT_ID,
  status: 'draft',
  flavourKey: 'core/spike',
  flavourVersion: '1.0.0',
  title: 'Investigate cache',
  parentDraftId: null,
  updatedAt: '2026-01-01T12:00:00.000Z',
};

const draftResponse: TicketDraftResponse = {
  id: DRAFT_ID,
  status: 'draft',
  flavourKey: 'core/spike',
  flavourVersion: '1.0.0',
  site: 'example',
  project: 'DEMO',
  parentDraftId: null,
  childDraftIds: [],
  spec: {
    schema: 'ambrosio.ticket/spike@1',
    draftId: DRAFT_ID,
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: 'Investigate cache',
    sections: {},
    references: [],
    classification: 'internal',
  },
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

const SPEC_HASH = hashPayload(draftResponse.spec);

const readyValidation: TicketValidationResponse = {
  flavour: 'core/spike',
  specHash: SPEC_HASH,
  ready: true,
  results: [{ rule: 'title-is-imperative', passed: true, message: 'ok' }],
};

const previewBase: TicketPreviewResponse = {
  markdown: '# Title',
  providerBody: { type: 'doc' },
  fieldMap: { summary: { value: 'Title', required: true } },
  parent: null,
  payload: previewPayload,
  payloadHash: PAYLOAD_HASH,
  boardResolution: { kind: 'use', boardId: '12', boardName: 'Demo board', boardType: 'scrum' },
  boardFilter: { mismatch: null },
  allowBacklog: false,
  placementPlan: [],
  citations: [],
  iterationOptions: [
    { id: '55', name: 'Sprint 55', state: 'active' },
    { id: '56', name: 'Sprint 56', state: 'future' },
  ],
};

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TicketsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const TRACKER_PROVIDER = {
  id: 'tracker',
  label: 'Tracker',
  capabilities: { boards: true, iterations: true, publish: true, search: true },
} as const;

const NONE_PROVIDER = {
  id: 'none',
  label: 'No provider',
  capabilities: { boards: false, iterations: false, publish: false, search: false },
} as const;

function providerResult(data: typeof TRACKER_PROVIDER | typeof NONE_PROVIDER): {
  readonly data: typeof data;
  readonly isLoading: false;
  readonly isError: false;
  readonly error: null;
} {
  return { data, isLoading: false, isError: false, error: null };
}

function stubHappyPath(): void {
  hooks.useTicketDrafts.mockReturnValue(infiniteDrafts([draftSummary]));
  hooks.useFlavours.mockReturnValue({
    data: {
      items: [
        {
          profile: 'core',
          active: true,
          flavours: [{ key: 'core/spike', version: '1.0.0', title: 'Spike' }],
        },
      ],
    },
    isLoading: false,
    isError: false,
  });
  hooks.useCreateTicketDraft.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  hooks.useTicketDraft.mockReturnValue({
    data: draftResponse,
    isLoading: false,
    refetch: vi.fn(),
  });
  hooks.useTicketPreview.mockReturnValue({
    data: previewBase,
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  });
  hooks.useValidateTicketDraft.mockReturnValue({
    mutateAsync: vi.fn().mockResolvedValue(readyValidation),
    isPending: false,
  });
  hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  hooks.useProposeDescriptionUpdate.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  hooks.useTicketTreeMembers.mockReturnValue({
    members: [],
    isLoading: false,
    isError: false,
    isComplete: true,
  });
  hooks.useTicketTreeValidations.mockReturnValue({
    byDraftId: {},
    isLoading: false,
    isComplete: true,
  });
  hooks.useTicketInterview.mockReturnValue({
    events: [],
    status: 'closed',
    lastEventId: undefined,
  });
  hooks.useTicketProvider.mockReturnValue(providerResult(TRACKER_PROVIDER));
  hooks.useTicketBoards.mockReturnValue({ data: { items: [] }, isLoading: false });
  hooks.useTicketIterations.mockReturnValue({ data: { items: [] }, isLoading: false });
  hooks.useToggles.mockReturnValue({
    data: { items: [{ key: 'tickets.writes.enabled', mode: 'on', locked: false }] },
    isLoading: false,
  });
  hooks.useCreateApproval.mockReturnValue({
    mutateAsync: vi.fn().mockResolvedValue({
      id: CREATE_APPROVAL_ID,
      action: 'ticket.issue.create',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    }),
    isPending: false,
  });
}

beforeEach(() => {
  stubHappyPath();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('TicketsPage draft list', () => {
  it('renders drafts with loading, empty and error states and stable test ids', async () => {
    hooks.useTicketDrafts.mockReturnValue({
      isLoading: true,
      isError: false,
      data: undefined,
      refetch: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    const { rerender } = renderPage();
    expect(screen.getByTestId('tickets-page')).toBeInTheDocument();
    expect(screen.getByTestId('draft-list-skeleton')).toBeInTheDocument();

    hooks.useTicketDrafts.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { pages: [{ items: [] }] },
      refetch: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TicketsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('tickets-empty')).toBeInTheDocument();

    hooks.useTicketDrafts.mockReturnValue({
      isLoading: false,
      isError: true,
      error: {
        status: 500,
        code: 'internal',
        title: 'Server error',
        detail: 'Database unavailable',
      },
      refetch: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TicketsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('tickets-error')).toBeInTheDocument();
    expect(screen.getByText('Database unavailable')).toBeInTheDocument();
    const refetch = vi.fn();
    hooks.useTicketDrafts.mockReturnValue({
      isLoading: false,
      isError: true,
      error: {
        status: 500,
        code: 'internal',
        title: 'Server error',
        detail: 'Database unavailable',
      },
      refetch,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TicketsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);

    stubHappyPath();
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TicketsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('draft-list')).toBeInTheDocument();
    expect(screen.getByTestId(`draft-row-${DRAFT_ID}`)).toBeInTheDocument();
  });
});

describe('PublishDialog placement', () => {
  it('does not treat a backlog choice as complete when allowBacklog is false', () => {
    const tree = defaultTreePlacement({ kind: 'backlog' });
    expect(treePlacementComplete('12', 'scrum', tree, false)).toBe(false);
    expect(treePlacementComplete('12', 'scrum', tree, true)).toBe(true);
  });

  it('reconciles an in-flight create step with a published draft status from the server', () => {
    const pending = {
      draftId: DRAFT_ID,
      payloadHash: PAYLOAD_HASH,
      create: { status: 'in_flight' as const },
    };
    const draft = { ...draftResponse, status: 'published' as const, issueKey: 'DEMO-1' };
    const next = reconcilePublishResultWithDraft(draft, pending);
    expect(next?.create.status).toBe('succeeded');
    expect(next?.issueKey).toBe('DEMO-1');
  });

  it('does not invent a publish result when only the draft status is known', () => {
    const draft = { ...draftResponse, status: 'publishing' as const };
    expect(reconcilePublishResultWithDraft(draft, null)).toBeNull();
  });

  it('keeps the iteration question mandatory, highlights the active iteration without preselecting it, and shows backlog only when allowBacklog is true', async () => {
    const user = userEvent.setup();
    const onIterationChoiceChange = vi.fn();
    const previewMeta = readPublishPreviewMeta({ ...previewBase, allowBacklog: true });
    const { rerender } = render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'unset' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'unset' }}
        onIterationChoiceChange={onIterationChoiceChange}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );

    const iterationQuestion = screen.getByTestId('iteration-question');
    expect(iterationQuestion).toBeInTheDocument();
    expect(within(iterationQuestion).getByText('Active iteration')).toBeInTheDocument();
    const activeRadio = within(iterationQuestion).getByTestId(sprintOptionId('55'));
    expect(activeRadio).not.toBeChecked();
    expect(screen.getByTestId('sprint-backlog-option')).toBeInTheDocument();
    expect(screen.getByTestId('publish-button')).toBeDisabled();

    await user.click(screen.getByTestId(sprintOptionId('56')));
    expect(onIterationChoiceChange).toHaveBeenCalledWith({ kind: 'sprint', sprintId: '56' });

    rerender(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={readPublishPreviewMeta(previewBase)}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'sprint', sprintId: '56' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'sprint', sprintId: '56' }}
        onIterationChoiceChange={onIterationChoiceChange}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('sprint-backlog-option')).not.toBeInTheDocument();
  });

  it('shows a mandatory board chooser with the server reason after board 404 and blocks publish on filter mismatch', () => {
    const askPreview = {
      ...previewBase,
      boardResolution: { kind: 'ask' as const, reason: 'board 123 returned 404' },
      boardFilter: { mismatch: null },
    };
    const previewMeta = readPublishPreviewMeta(askPreview);
    const { rerender } = render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [{ id: '9', name: 'Rescue board', kind: 'scrum', containers: ['DEMO'] }] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'sprint', sprintId: '55' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'sprint', sprintId: '55' }}
        onIterationChoiceChange={vi.fn()}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    const chooser = screen.getByTestId('board-chooser');
    expect(within(chooser).getByText('board 123 returned 404')).toBeInTheDocument();
    expect(screen.getByTestId('publish-button')).toBeDisabled();

    const filterOkMeta = readPublishPreviewMeta(
      {
        ...askPreview,
        boardFilter: { checkedBoardId: '9', mismatch: null },
      },
      false,
      '9',
    );
    rerender(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [{ id: '9', name: 'Rescue board', kind: 'scrum', containers: ['DEMO'] }] }}
        iterations={{ items: [] }}
        previewMeta={filterOkMeta}
        selectedBoardId="9"
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'sprint', sprintId: '55' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'sprint', sprintId: '55' }}
        onIterationChoiceChange={vi.fn()}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    expect(screen.getByTestId('publish-button')).toBeEnabled();

    const mismatchMeta = readPublishPreviewMeta({
      ...previewBase,
      boardFilter: { mismatch: 'The issue would not match the board filter.' },
    });
    rerender(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={mismatchMeta}
        selectedBoardId="12"
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'sprint', sprintId: '55' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'sprint', sprintId: '55' }}
        onIterationChoiceChange={vi.fn()}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    const publishButton = screen.getByTestId('publish-button');
    expect(publishButton).toBeDisabled();
    expect(
      screen.getAllByText('The issue would not match the board filter.').length,
    ).toBeGreaterThan(0);
  });
});

describe('TicketsPage publish approvals', () => {
  it('issues a create approval with the payload hash shown in the dialog, then publishes', async () => {
    const user = userEvent.setup();
    const createApprovalMock = vi.fn().mockResolvedValue({
      id: CREATE_APPROVAL_ID,
      action: 'ticket.issue.create',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    });
    hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApprovalMock, isPending: false });
    const publishMock = vi
      .fn()
      .mockResolvedValue({
        draftId: DRAFT_ID,
        payloadHash: PAYLOAD_HASH,
        create: { status: 'pending' },
      });
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await waitFor(() => {
      expect(screen.getByText('Ready')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));

    const publishButton = screen.getByTestId('publish-button');
    await waitFor(() => {
      expect(publishButton).toBeEnabled();
    });
    await user.click(publishButton);

    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(within(dialog).queryByText(/payload changed/i)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/board=12/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Title/)).toBeInTheDocument();
    expect(within(dialog).getByText(/"sprintId":"55"/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        publishApprovalPayloadHash(
          buildPublishConfirmView({
            provider: 'tracker',
            draft: draftResponse,
            preview: previewBase,
            boardId: '12',
            placement: { kind: 'sprint', boardId: '12', sprintId: '55' },
            childDraftIds: [],
            saveBoardAsDefault: false,
          }),
        ),
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeEnabled();
    expect(publishMock).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(createApprovalMock).toHaveBeenCalled();
    });
    type CreateApprovalInput = { readonly payload: unknown };
    const firstCall = createApprovalMock.mock.calls[0]?.[0] as CreateApprovalInput | undefined;
    const issuedHash = firstCall === undefined ? '' : hashPayload(firstCall.payload);
    expect(createApprovalMock).toHaveBeenCalledTimes(1);
    expect(createApprovalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ticket.issue.create',
        binding: { destination: 'tracker:DEMO' },
      }),
    );
    expect(publishMock).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: CREATE_APPROVAL_ID,
        payloadHash: issuedHash,
      }),
    );
  });

  it('blocks Publish when the draft is already published and linked to an issue', async () => {
    const user = userEvent.setup();
    const importedSpec = {
      schema: 'ambrosio.ticket/spike@1',
      origin: 'imported' as const,
      source: { issue: 'DEMO-99', snapshot: 'snap' },
      flavour: { key: 'core/spike', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: 'Investigate cache',
      sections: {},
      references: [],
      classification: 'internal' as const,
    };
    hooks.useTicketDraft.mockReturnValue({
      data: { ...draftResponse, status: 'published', issueKey: 'DEMO-99', spec: importedSpec },
      isLoading: false,
    });
    hooks.useValidateTicketDraft.mockReturnValue({
      mutateAsync: vi.fn().mockResolvedValue({
        ...readyValidation,
        specHash: hashPayload(importedSpec),
      }),
      isPending: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    expect(screen.queryByTestId('publish-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('confirm-placement-button')).toBeInTheDocument();
  });

  it.each([
    ['approval_required', 409],
    ['approval_invalid', 403],
    ['approval_used', 403],
    ['stale', 403],
  ] as const)('surfaces %s from publish without retrying automatically', async (code, status) => {
    const user = userEvent.setup();
    const publishMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error(code), { status, code, title: code }));
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    await user.click(screen.getByTestId('publish-button'));
    await user.click(
      within(await screen.findByTestId('confirm-write-dialog')).getByRole('button', {
        name: 'Confirm',
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('publish-operation-error')).toHaveTextContent(
        /fresh confirmation/i,
      );
    });
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('confirm-write-dialog')).not.toBeInTheDocument();
  });

  it('clears iteration choice when switching drafts on the same board', async () => {
    const user = userEvent.setup();
    const secondSummary = {
      ...draftSummary,
      id: SECOND_DRAFT_ID,
      title: 'Second draft',
      flavourVersion: '1.0.0',
    };
    hooks.useTicketDrafts.mockReturnValue(infiniteDrafts([draftSummary, secondSummary]));
    hooks.useTicketDraft.mockImplementation((id: string | undefined) => ({
      data:
        id === SECOND_DRAFT_ID
          ? { ...draftResponse, id: SECOND_DRAFT_ID, title: 'Second draft' }
          : draftResponse,
      isLoading: false,
    }));
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    expect(screen.getByTestId(sprintOptionId('55'))).toBeChecked();
    await user.click(screen.getByTestId(`draft-row-${SECOND_DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.getByTestId(sprintOptionId('55'))).not.toBeChecked();
  });

  it('keeps publish disabled when validation reports ready but an unknown rule failed', async () => {
    const user = userEvent.setup();
    const unknownRuleReport: TicketValidationResponse = {
      ...readyValidation,
      ready: true,
      results: [{ rule: 'unknown-rule', passed: true, message: 'unexpected rule id' }],
    };
    expect(isValidationReady(unknownRuleReport)).toBe(false);
    hooks.useValidateTicketDraft.mockReturnValue({
      mutateAsync: vi.fn().mockResolvedValue(unknownRuleReport),
      isPending: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await waitFor(() => {
      expect(screen.getByText('Not ready')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    await waitFor(() => {
      expect(screen.getByTestId('publish-button')).toBeDisabled();
    });
  });

  it('shows export-only copy actions when tickets.writes.enabled is off', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const publishMock = vi.fn();
    const createApprovalMock = vi.fn();
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApprovalMock, isPending: false });
    hooks.useToggles.mockReturnValue({
      data: { items: [{ key: 'tickets.writes.enabled', mode: 'off', locked: false }] },
      isLoading: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.getByTestId('export-copy-markdown')).toBeInTheDocument();
    expect(screen.getByTestId('export-copy-provider-body')).toBeInTheDocument();
    expect(screen.queryByTestId('publish-button')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('export-copy-markdown'));
    await user.click(screen.getByTestId('export-copy-provider-body'));
    expect(writeText).toHaveBeenCalledWith('# Title');
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(previewBase.providerBody, null, 2));
    expect(publishMock).not.toHaveBeenCalled();
    expect(createApprovalMock).not.toHaveBeenCalled();
    expect(hooks.useTicketBoards).toHaveBeenCalledWith(undefined);
    expect(hooks.useTicketIterations).toHaveBeenCalledWith(undefined);
  });

  it('offers Resume publish when the draft status is publishing', async () => {
    const user = userEvent.setup();
    hooks.useTicketDraft.mockReturnValue({
      data: { ...draftResponse, status: 'publishing' },
      isLoading: false,
      refetch: vi.fn(),
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    expect(screen.getByRole('button', { name: 'Resume publish' })).toBeEnabled();
  });

  it('reopens place confirmation after canceling the place ConfirmWriteDialog', async () => {
    const user = userEvent.setup();
    const createApprovalMock = vi.fn().mockResolvedValue({
      id: CREATE_APPROVAL_ID,
      action: 'ticket.issue.create',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    });
    const placeApprovalId = '33333333-3333-4333-8333-333333333333';
    const publishMock = vi.fn().mockResolvedValue({
      draftId: DRAFT_ID,
      payloadHash: PAYLOAD_HASH,
      create: { status: 'succeeded' },
      place: { status: 'pending' },
      issueKey: 'DEMO-7',
    });
    hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApprovalMock, isPending: false });
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    await user.click(screen.getByTestId('publish-button'));
    const createDialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(createDialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(publishMock).toHaveBeenCalledTimes(1));
    const placeDialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(placeDialog).getByRole('button', { name: 'Cancel' }));
    createApprovalMock.mockResolvedValueOnce({
      id: placeApprovalId,
      action: 'ticket.issue.update',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    });
    await user.click(screen.getByTestId('confirm-placement-button'));
    expect(await screen.findByTestId('confirm-write-dialog')).toBeInTheDocument();
  });

  it('keeps Publish disabled while a child preview is still loading', async () => {
    const user = userEvent.setup();
    const childId = '33333333-3333-4333-8333-333333333333';
    hooks.useTicketDraft.mockReturnValue({
      data: { ...draftResponse, childDraftIds: [childId] },
      isLoading: false,
    });
    hooks.useTicketTreeMembers.mockReturnValue({
      members: [],
      isLoading: true,
      isError: false,
      isComplete: false,
    });
    hooks.useTicketTreeValidations.mockReturnValue({
      byDraftId: {},
      isLoading: true,
      isComplete: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.getByTestId('publish-button')).toBeDisabled();
    expect(screen.getByText(/child drafts for this tree/i)).toBeInTheDocument();
  });
});

describe('TicketsPage preview tab', () => {
  it('renders markdown, field map, parent, placement plan, filter warning and unit chips', async () => {
    const user = userEvent.setup();
    const unitKey = 'cache-guide';
    const unitRef = `${unitKey}@r1`;
    hooks.useTicketDraft.mockReturnValue({
      data: {
        ...draftResponse,
        spec: {
          ...draftResponse.spec,
          references: [{ ref: unitRef, role: 'context' }],
        },
      },
      isLoading: false,
      refetch: vi.fn(),
    });
    hooks.useTicketPreview.mockReturnValue({
      data: {
        ...previewBase,
        markdown: '# Investigate cache',
        fieldMap: {
          summary: { value: 'Investigate cache', required: true },
          notes: { value: 'Optional notes', required: false },
        },
        parent: { issueKey: 'DEMO-EPIC' },
        boardFilter: { mismatch: 'The issue would not match the board filter.' },
        placementPlan: [
          { draftId: DRAFT_ID, choice: { kind: 'sprint', boardId: '12', sprintId: '55' } },
          { draftId: DRAFT_ID, choice: { kind: 'backlog', boardId: '12' } },
          {
            draftId: DRAFT_ID,
            choice: { kind: 'kanban', boardId: '12', confirmNoSprint: true },
          },
        ],
      },
      isLoading: false,
      isPlaceholderData: false,
      refetch: vi.fn(),
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Preview' }));
    const panel = screen.getByTestId('ticket-preview');
    expect(panel).toBeInTheDocument();
    expect(within(panel).getAllByText(/Investigate cache/).length).toBeGreaterThan(0);
    expect(
      within(panel).getByText('The issue would not match the board filter.'),
    ).toBeInTheDocument();
    expect(within(panel).getByText(/DEMO-EPIC/)).toBeInTheDocument();
    expect(within(panel).getByText('Optional notes')).toBeInTheDocument();
    expect(within(panel).getByText('No')).toBeInTheDocument();
    const chip = within(panel).getByRole('link', { name: `Open unit ${unitKey} revision 1` });
    expect(chip).toHaveAttribute('href', `/brain/units/${encodeURIComponent(unitKey)}`);
  });
});

describe('TicketsPage description update', () => {
  it('runs description update only after ticket.issue.update approval with the issue destination', async () => {
    const user = userEvent.setup();
    const createApprovalMock = vi.fn().mockResolvedValue({
      id: CREATE_APPROVAL_ID,
      action: 'ticket.issue.update',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    });
    const descriptionUpdateMock = vi.fn().mockResolvedValue({
      draftId: DRAFT_ID,
      operation: { status: 'succeeded' },
    });
    hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApprovalMock, isPending: false });
    hooks.useProposeDescriptionUpdate.mockReturnValue({
      mutateAsync: descriptionUpdateMock,
      isPending: false,
    });
    hooks.useTicketDraft.mockReturnValue({
      data: {
        ...draftResponse,
        status: 'published',
        issueKey: 'DEMO-42',
        spec: {
          ...draftResponse.spec,
          origin: 'imported',
          source: { issue: 'DEMO-42', snapshot: 'snap-1' },
        },
      },
      isLoading: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByRole('button', { name: 'Propose description update' }));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(within(dialog).getByText('tracker:DEMO-42')).toBeInTheDocument();
    expect(descriptionUpdateMock).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(createApprovalMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ticket.issue.update',
          binding: { destination: 'tracker:DEMO-42' },
        }),
      );
    });
    expect(descriptionUpdateMock).toHaveBeenCalledWith({
      id: DRAFT_ID,
      approvalId: CREATE_APPROVAL_ID,
    });
  });

  it('previews the provider body, requires ConfirmWriteDialog approval, and stays hidden for drafts without a linked issue or when writes are off', async () => {
    const user = userEvent.setup();
    hooks.useTicketDraft.mockReturnValue({
      data: {
        ...draftResponse,
        status: 'published',
        spec: {
          schema: 'ambrosio.ticket/spike@1',
          origin: 'imported',
          source: { issue: 'DEMO-42', snapshot: 'snap-1' },
          flavour: { key: 'core/spike', version: '1.0.0' },
          target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
          title: 'Investigate cache',
          sections: {},
          references: [],
          classification: 'internal',
        },
      },
      isLoading: false,
    });
    hooks.useTicketPreview.mockReturnValue({
      data: previewBase,
      isLoading: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.getByTestId('description-update-panel')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Propose description update' }));
    expect(await screen.findByTestId('confirm-write-dialog')).toBeInTheDocument();

    cleanup();
    hooks.useToggles.mockReturnValue({
      data: { items: [{ key: 'tickets.writes.enabled', mode: 'off', locked: false }] },
      isLoading: false,
    });
    hooks.useTicketPreview.mockReturnValue({ data: previewBase, isLoading: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.queryByTestId('description-update-panel')).not.toBeInTheDocument();
  });

  it('hides the panel for an imported draft that is linked but not yet published', async () => {
    const user = userEvent.setup();
    const importedSpec = {
      schema: 'ambrosio.ticket/spike@1',
      origin: 'imported' as const,
      source: { issue: 'DEMO-55', snapshot: 'snap' },
      flavour: { key: 'core/spike', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: 'Investigate cache',
      sections: {},
      references: [],
      classification: 'internal' as const,
    };
    hooks.useTicketDraft.mockReturnValue({
      data: {
        ...draftResponse,
        status: 'draft',
        issueKey: 'DEMO-55',
        spec: importedSpec,
      },
      isLoading: false,
      refetch: vi.fn(),
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.queryByTestId('description-update-panel')).not.toBeInTheDocument();
  });

  it('hides the panel for studio drafts without a published issue key', async () => {
    const user = userEvent.setup();
    hooks.useTicketDraft.mockReturnValue({
      data: { ...draftResponse, status: 'published' },
      isLoading: false,
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    expect(screen.queryByTestId('description-update-panel')).not.toBeInTheDocument();
  });
});

describe('PublishDialog tree placement', () => {
  const childId = '33333333-3333-4333-8333-333333333333';

  it('keeps Publish disabled until every ticket has a per-ticket choice', () => {
    const previewMeta = readPublishPreviewMeta(previewBase);
    const tree = {
      rootDraftId: DRAFT_ID,
      childDraftIds: [childId],
      applyToAll: false,
      rootChoice: { kind: 'unset' as const },
      perTicketChoices: {
        [DRAFT_ID]: { kind: 'sprint' as const, sprintId: '55' },
        [childId]: { kind: 'unset' as const },
      },
    };
    expect(treePlacementComplete('12', 'scrum', tree, false)).toBe(false);
    const body = buildPublishPlacementBody(previewMeta, '', 'scrum', tree);
    expect(body).toBeNull();
    render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[childId]}
        applyPlacementToAll={false}
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={tree}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'unset' }}
        onIterationChoiceChange={vi.fn()}
        draftTitlesById={{ [DRAFT_ID]: 'Root', [childId]: 'Child ticket' }}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    expect(screen.getByText('Child ticket')).toBeInTheDocument();
    expect(screen.getByTestId('publish-button')).toBeDisabled();
  });

  it('builds per-ticket placement when every draft has a choice', () => {
    const previewMeta = readPublishPreviewMeta(previewBase);
    const tree = {
      rootDraftId: DRAFT_ID,
      childDraftIds: [childId],
      applyToAll: false,
      rootChoice: { kind: 'unset' as const },
      perTicketChoices: {
        [DRAFT_ID]: { kind: 'sprint' as const, sprintId: '55' },
        [childId]: { kind: 'sprint' as const, sprintId: '56' },
      },
    };
    const body = buildPublishPlacementBody(previewMeta, '', 'scrum', tree);
    expect(body).toEqual({
      mode: 'per-ticket',
      choices: {
        [DRAFT_ID]: { kind: 'sprint', boardId: '12', sprintId: '55' },
        [childId]: { kind: 'sprint', boardId: '12', sprintId: '56' },
      },
    });
  });

  it('uses apply-to-all with one shared choice when the checkbox is enabled', () => {
    const previewMeta = readPublishPreviewMeta({ ...previewBase, allowBacklog: true });
    const tree = {
      rootDraftId: DRAFT_ID,
      childDraftIds: [childId],
      applyToAll: true,
      rootChoice: { kind: 'backlog' as const },
      perTicketChoices: {},
    };
    const body = buildPublishPlacementBody(previewMeta, '', 'scrum', tree);
    expect(body).toEqual({ mode: 'all', choice: { kind: 'backlog', boardId: '12' } });
  });
});

describe('PublishDialog kanban', () => {
  it('keeps Publish disabled until board-only placement is confirmed', () => {
    const previewMeta = readPublishPreviewMeta({
      ...previewBase,
      boardResolution: { kind: 'use', boardId: '99', boardName: 'Kanban', boardType: 'kanban' },
      boardFilter: { mismatch: null },
      allowBacklog: false,
    });
    render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll={false}
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'unset' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'unset' }}
        onIterationChoiceChange={vi.fn()}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    expect(screen.getByTestId('publish-button')).toBeDisabled();
    expect(screen.getByTestId('kanban-no-sprint-confirm')).toBeInTheDocument();
  });

  it('enables Publish with confirmNoSprint after the kanban checkbox is confirmed', () => {
    const previewMeta = readPublishPreviewMeta({
      ...previewBase,
      boardResolution: { kind: 'use', boardId: '99', boardName: 'Kanban', boardType: 'kanban' },
      boardFilter: { mismatch: null },
      allowBacklog: false,
    });
    const onIterationChoiceChange = vi.fn();
    const { rerender } = render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll={false}
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'unset' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'unset' }}
        onIterationChoiceChange={onIterationChoiceChange}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    const placement = buildPublishPlacementBody(previewMeta, '', 'kanban', {
      ...defaultTreePlacement({ kind: 'kanban', confirmed: true }),
      rootDraftId: DRAFT_ID,
    });
    expect(placement).toEqual({ kind: 'kanban', boardId: '99', confirmNoSprint: true });
    rerender(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={previewMeta}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[]}
        applyPlacementToAll={false}
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'kanban', confirmed: true })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'kanban', confirmed: true }}
        onIterationChoiceChange={onIterationChoiceChange}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
      />,
    );
    expect(screen.getByTestId('publish-button')).toBeEnabled();
  });
});

describe('TicketsPage publish recovery and partial failure', () => {
  beforeEach(() => {
    stubHappyPath();
  });

  it('lists every created issue on partial failure with no delete action', () => {
    const childId = '33333333-3333-4333-8333-333333333333';
    render(
      <PublishDialog
        preview={previewBase}
        validation={readyValidation}
        boards={{ items: [] }}
        iterations={{ items: [] }}
        previewMeta={readPublishPreviewMeta(previewBase)}
        selectedBoardId=""
        onBoardChange={vi.fn()}
        saveBoardAsDefault={false}
        onSaveBoardAsDefaultChange={vi.fn()}
        childDraftIds={[childId]}
        applyPlacementToAll
        onApplyPlacementToAllChange={vi.fn()}
        treePlacement={defaultTreePlacement({ kind: 'sprint', sprintId: '55' })}
        onPerTicketIterationChange={vi.fn()}
        iterationChoice={{ kind: 'sprint', sprintId: '55' }}
        onIterationChoiceChange={vi.fn()}
        writesEnabled
        providerLabel="Tracker"
        onCopyMarkdown={vi.fn()}
        onCopyProviderBody={vi.fn()}
        onPublish={vi.fn()}
        recoveryConfirmed={false}
        onConfirmRecovery={vi.fn()}
        publishResult={{
          draftId: DRAFT_ID,
          payloadHash: PAYLOAD_HASH,
          create: { status: 'succeeded' },
          place: { status: 'failed' },
          issueKey: 'DEMO-1',
          issueKeysByDraftId: { [DRAFT_ID]: 'DEMO-1', [childId]: 'DEMO-2' },
        }}
      />,
    );
    const checklist = screen.getByTestId('publish-cleanup-checklist');
    expect(within(checklist).getByText(/DEMO-1/)).toBeInTheDocument();
    expect(within(checklist).getByText(/DEMO-2/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
  });

  it('requires recovery confirmation before continuing publish', async () => {
    const user = userEvent.setup();
    const publishMock = vi.fn().mockResolvedValue({
      draftId: DRAFT_ID,
      payloadHash: PAYLOAD_HASH,
      create: {
        status: 'pending',
        needsRecoveryConfirmation: true,
        recoveryCandidate: {
          issueKey: 'DEMO-9',
          operationId: '55555555-5555-4555-8555-555555555555',
        },
      },
    });
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    await user.click(screen.getByTestId('publish-button'));
    await user.click(
      within(await screen.findByTestId('confirm-write-dialog')).getByRole('button', {
        name: 'Confirm',
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('publish-recovery-prompt')).toBeInTheDocument();
    });
    expect(publishMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Confirm recovery match' }));
    const recoveryDialog = await screen.findByTestId('recovery-match-dialog');
    expect(within(recoveryDialog).getByText(/DEMO-9/)).toBeInTheDocument();
    await user.click(within(recoveryDialog).getByRole('button', { name: 'Confirm match' }));
    await waitFor(() => {
      expect(publishMock).toHaveBeenCalledTimes(2);
    });
    expect(publishMock.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        recoveryConfirmation: {
          issueKey: 'DEMO-9',
          operationId: '55555555-5555-4555-8555-555555555555',
        },
      }),
    );
  });
});

describe('TicketsPage interview', () => {
  beforeEach(() => {
    stubHappyPath();
  });

  it('shows the gateway error message when the only stream event is an error', async () => {
    const user = userEvent.setup();
    hooks.useTicketInterview.mockImplementation((_id, request) => {
      if (request === undefined) {
        return { events: [], status: 'closed', lastEventId: undefined };
      }
      return {
        events: [{ type: 'error', message: 'Cursor quota exceeded' }],
        status: 'open',
        lastEventId: undefined,
      };
    });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.type(screen.getByLabelText('Answer'), 'Hi{Enter}');
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Cursor quota exceeded');
    });
  });

  it('keeps the second interview turn open after the first turn ends', async () => {
    const user = userEvent.setup();
    let turn = 0;
    hooks.useTicketInterview.mockImplementation(
      (_id, request: InterviewTicketDraftRequest | undefined) => {
        if (request === undefined) {
          return { events: [], status: 'closed', lastEventId: undefined };
        }
        turn = request.turnId ?? 0;
        if (turn === 1) {
          return {
            events: [{ type: 'final', blocks: [{ kind: 'answer', text: 'Done' }] }],
            status: 'closed',
            lastEventId: undefined,
          };
        }
        return { events: [], status: 'open', lastEventId: undefined };
      },
    );
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.type(screen.getByLabelText('Answer'), 'first{Enter}');
    await waitFor(() => {
      expect(turn).toBe(1);
    });
    await user.type(screen.getByLabelText('Answer'), 'second{Enter}');
    await waitFor(() => {
      expect(turn).toBeGreaterThan(1);
    });
  });
});

describe('InterviewPanel', () => {
  it('submits the answer when Enter is pressed in the answer field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<InterviewPanel events={[]} status="closed" onSubmit={onSubmit} onCancel={vi.fn()} />);
    const field = screen.getByLabelText('Answer');
    await user.type(field, 'Scope?{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('Scope?');
  });

  it('inserts a newline with Shift+Enter and submits from the Send button', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    render(<InterviewPanel events={[]} status="closed" onSubmit={onSubmit} onCancel={onCancel} />);
    const field = screen.getByLabelText('Answer');
    await user.type(field, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(field).toHaveValue('line one\nline two');
    await user.clear(field);
    await user.type(field, 'answer');
    await user.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(onSubmit).toHaveBeenCalledWith('answer');
  });

  it('exposes aria-live polite on the interview region', () => {
    render(<InterviewPanel events={[]} status="closed" onSubmit={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId('interview-panel')).toHaveAttribute('aria-live', 'polite');
  });

  it('calls onCancel when Escape is pressed in the answer field while streaming', () => {
    const onCancel = vi.fn();
    render(<InterviewPanel events={[]} status="open" onSubmit={vi.fn()} onCancel={onCancel} />);
    const field = screen.getByLabelText('Answer');
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
  });

  it('shows stream errors in the timeline alert region', () => {
    render(
      <InterviewPanel
        events={[]}
        status="error"
        streamError="The interview stream failed before any event arrived."
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/stream failed/i);
  });

  it('maps unavailable events to failed status output', () => {
    render(
      <InterviewPanel
        events={[{ type: 'unavailable', reason: 'No ticket writer configured' }]}
        status="closed"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByText(/No ticket writer configured/)).toBeInTheDocument();
  });
});

describe('FlavourPicker', () => {
  it('lists the active profile first and shows issue type details from flavours', () => {
    render(
      <FlavourPicker
        flavours={{
          items: [
            {
              profile: 'other',
              active: false,
              flavours: [{ key: 'other/task', version: '1.0.0', title: 'Task' }],
            },
            {
              profile: 'core',
              active: true,
              flavours: [{ key: 'core/spike', version: '1.0.0', title: 'Spike workflow' }],
            },
          ],
        }}
        flavourKey="core/spike"
        onFlavourChange={vi.fn()}
        site=""
        onSiteChange={vi.fn()}
        project=""
        onProjectChange={vi.fn()}
        parentItemKey=""
        onParentItemChange={vi.fn()}
        detailsByKey={{
          'core/spike': { issueType: 'Spike', workflow: 'Spike workflow' },
          'other/task': { issueType: 'Task', workflow: 'Task' },
        }}
      />,
    );
    expect(
      screen.getByText(/Selected core\/spike — issue type Spike, workflow Spike workflow/),
    ).toBeInTheDocument();
    expect(screen.getByTestId('flavour-select')).toBeInTheDocument();
  });
});

describe('TicketsPage provider awareness', () => {
  it('disables publishing and offers export when the provider cannot publish', async () => {
    const user = userEvent.setup();
    hooks.useTicketProvider.mockReturnValue(providerResult(NONE_PROVIDER));
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Publish' }));

    expect(screen.getByTestId('publish-unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('publish-button')).toBeDisabled();
    expect(screen.getByTestId('export-copy-markdown')).toBeInTheDocument();
    expect(hooks.useTicketBoards).toHaveBeenCalledWith(undefined);
  });

  it('asks for a fresh approval and does not retry when the draft changed since approval', async () => {
    const user = userEvent.setup();
    const createApprovalMock = vi.fn().mockResolvedValue({
      id: CREATE_APPROVAL_ID,
      action: 'ticket.issue.create',
      payloadHash: PAYLOAD_HASH,
      preview: {},
      binding: {},
      status: 'issued',
      issuedAt: '2026-01-01T12:00:00.000Z',
      expiresAt: '2026-01-01T12:15:00.000Z',
      consumedAt: null,
    });
    hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApprovalMock, isPending: false });
    const publishMock = vi.fn().mockRejectedValue({
      status: 409,
      code: 'payload_hash_mismatch',
      title: 'Payload changed',
    });
    hooks.usePublishTicketDraft.mockReturnValue({ mutateAsync: publishMock, isPending: false });
    renderPage();
    await user.click(screen.getByTestId(`draft-row-${DRAFT_ID}`));
    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    await waitFor(() => {
      expect(screen.getByText('Ready')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('tab', { name: 'Publish' }));
    await user.click(screen.getByTestId(sprintOptionId('55')));
    await waitFor(() => {
      expect(screen.getByTestId('publish-button')).toBeEnabled();
    });
    await user.click(screen.getByTestId('publish-button'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));

    const alert = await screen.findByTestId('publish-operation-error');
    expect(alert).toHaveTextContent('request a fresh approval');
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(createApprovalMock).toHaveBeenCalledTimes(1);
  });
});

describe('chipReferenceFromCitation', () => {
  it('maps knowledge-unit citations to unit chips', () => {
    const chip = chipReferenceFromCitation({ kind: 'ku', ref: 'not-a-unit-ref', label: 'Unit' });
    expect(chip.kind).toBe('unit');
  });

  it('maps source citations to resolved source chips', () => {
    expect(
      chipReferenceFromCitation({ kind: 'source', ref: 'src-1', label: 'Design note' }),
    ).toEqual({
      kind: 'source',
      label: 'Design note',
      sourceId: 'src-1',
      resolved: true,
    });
  });

  it('parses code citations into code chips with a line range', () => {
    expect(
      chipReferenceFromCitation({
        kind: 'code',
        ref: 'api:src/retry.ts@abc123#L10-L24',
        label: 'Retry',
      }),
    ).toEqual({
      kind: 'code',
      repo: 'api',
      path: 'src/retry.ts',
      sha: 'abc123',
      startLine: 10,
      endLine: 24,
      resolved: true,
    });
  });

  it('keeps a malformed code citation as an unresolved chip', () => {
    expect(chipReferenceFromCitation({ kind: 'code', ref: 'no-structure', label: 'Odd' })).toEqual({
      kind: 'source',
      label: 'Odd',
      sourceId: 'no-structure',
      resolved: false,
    });
  });
});
