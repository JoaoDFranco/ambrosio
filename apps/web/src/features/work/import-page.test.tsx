// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportWorkItemRow, WorkItemResponse } from '@ambrosio/schemas';

import { ImportPage } from './import-page';

const { useImportWorkItems, useTicketProvider } = vi.hoisted(() => ({
  useImportWorkItems: vi.fn(),
  useTicketProvider: vi.fn(),
}));

vi.mock('../../api/hooks/tickets', () => ({
  useTicketProvider,
}));

vi.mock('../../api/hooks/work', () => ({
  useImportWorkItems,
}));

const mutateAsync = vi.fn<(body: unknown) => Promise<{ items: readonly ImportWorkItemRow[] }>>();

const SEARCHABLE_PROVIDER = {
  id: 'tracker',
  label: 'Tracker',
  capabilities: { boards: true, iterations: true, publish: true, search: true },
} as const;

const WORK_ITEM_ID = '11111111-1111-4111-8111-111111111111';

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ImportPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutateAsync.mockReset();
  useTicketProvider.mockReturnValue({
    data: SEARCHABLE_PROVIDER,
    isLoading: false,
    isError: false,
    error: null,
  });
  useImportWorkItems.mockReturnValue({
    mutate: (
      body: unknown,
      options?: {
        onSuccess?: (value: { items: ImportWorkItemRow[] }) => void;
        onError?: (error: unknown) => void;
      },
    ) => {
      void mutateAsync(body).then(
        (value) => {
          options?.onSuccess?.({ items: [...value.items] });
        },
        (error: unknown) => {
          options?.onError?.(error);
        },
      );
    },
    mutateAsync,
    isPending: false,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ImportPage modes', () => {
  it.each([
    ['keys', 'Issue key', 'PROJ-42', { keys: ['PROJ-42'] }],
    [
      'urls',
      'Issue URL',
      'https://tracker.example/browse/PROJ-1',
      { urls: ['https://tracker.example/browse/PROJ-1'] },
    ],
    ['query', 'Provider query', 'open items for demo', { query: { text: 'open items for demo' } }],
    ['parent', 'Parent item', 'GROUP-100', { parent: 'GROUP-100' }],
  ] as const)(
    'submits %s import with the correct body and a labelled input',
    async (mode, label, value, expected) => {
      const user = userEvent.setup();
      mutateAsync.mockResolvedValue({ items: [] });
      renderPage();
      await user.click(screen.getByTestId(`import-mode-${mode}`));
      const input = screen.getByTestId('import-input');
      expect(screen.getByLabelText(label, { selector: 'input, textarea' })).toBe(input);
      await user.type(input, value);
      await user.click(screen.getByTestId('import-submit'));
      await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith(expected));
    },
  );

  it('rejects an invalid issue key inline before calling the server', async () => {
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByTestId('import-input');
    await user.type(input, 'bad-key');
    expect(screen.getByTestId('import-submit')).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Issue key must match PROJECT-123.');
    await user.click(screen.getByTestId('import-submit'));
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('rejects an invalid parent key and re-enables submit for a valid key', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('import-mode-parent'));
    const input = screen.getByTestId('import-input');
    await user.type(input, 'bad');
    expect(screen.getByTestId('import-submit')).toBeDisabled();
    await user.clear(input);
    await user.type(input, 'GROUP-42');
    expect(screen.getByTestId('import-submit')).toBeEnabled();
  });
});

describe('ImportPage provider awareness', () => {
  it('blocks query mode and explains why when the provider cannot search', async () => {
    const user = userEvent.setup();
    useTicketProvider.mockReturnValue({
      data: {
        ...SEARCHABLE_PROVIDER,
        capabilities: { ...SEARCHABLE_PROVIDER.capabilities, search: false },
      },
      isLoading: false,
      isError: false,
      error: null,
    });
    renderPage();
    await user.click(screen.getByTestId('import-mode-query'));
    await user.type(screen.getByTestId('import-input'), 'anything');

    expect(screen.getByTestId('import-submit')).toBeDisabled();
    expect(screen.getByText(/Tracker cannot search/)).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('blocks query mode until the provider has loaded', async () => {
    const user = userEvent.setup();
    useTicketProvider.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
    });
    renderPage();
    await user.click(screen.getByTestId('import-mode-query'));
    await user.type(screen.getByTestId('import-input'), 'anything');

    expect(screen.getByTestId('import-submit')).toBeDisabled();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('describes provider search in query mode when the provider supports it', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('import-mode-query'));

    expect(screen.getByText('Searches Tracker with the free text you enter.')).toBeInTheDocument();
  });
});

describe('ImportPage states', () => {
  it('shows the initial empty state, then a distinct message after a zero-item import', async () => {
    const user = userEvent.setup();
    mutateAsync.mockResolvedValue({ items: [] });
    renderPage();
    expect(screen.getByText('No imports yet')).toBeInTheDocument();
    await user.type(screen.getByTestId('import-input'), 'PROJ-1');
    await user.click(screen.getByTestId('import-submit'));
    await waitFor(() => expect(screen.getByTestId('import-empty-result')).toBeInTheDocument());
    expect(screen.queryByText('No imports yet')).not.toBeInTheDocument();
  });

  it('clears prior results when a later import fails', async () => {
    const user = userEvent.setup();
    const rowItem: WorkItemResponse = {
      id: WORK_ITEM_ID,
      title: 'Imported task',
      origin: 'imported',
      importedVia: 'key',
      status: 'inbox',
      ticketKey: 'PROJ-9',
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-01T12:00:00.000Z',
    };
    mutateAsync
      .mockResolvedValueOnce({
        items: [
          {
            item: rowItem,
            disposition: 'created',
            readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
          },
        ],
      })
      .mockRejectedValueOnce({
        status: 502,
        code: 'external_failed',
        title: 'external_failed',
        detail: 'The provider rejected the query.',
      });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-9');
    await user.click(screen.getByTestId('import-submit'));
    expect(await screen.findByTestId('import-result-PROJ-9')).toBeInTheDocument();
    await user.click(screen.getByTestId('import-submit'));
    expect(await screen.findByTestId('import-error')).toBeInTheDocument();
    expect(screen.queryByTestId('import-result-PROJ-9')).not.toBeInTheDocument();
  });

  it('shows server ProblemDetails in import-error', async () => {
    const user = userEvent.setup();
    mutateAsync.mockRejectedValue({
      status: 502,
      code: 'external_failed',
      title: 'external_failed',
      detail: 'The provider rejected the query.',
    });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-9');
    await user.click(screen.getByTestId('import-submit'));
    const alert = await screen.findByTestId('import-error');
    expect(alert).toHaveTextContent('The provider rejected the query.');
  });

  it('clears server errors and hides stale results when the import mode changes', async () => {
    const user = userEvent.setup();
    mutateAsync.mockRejectedValue({
      status: 502,
      code: 'external_failed',
      title: 'external_failed',
      detail: 'The provider rejected the query.',
    });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-1');
    await user.click(screen.getByTestId('import-submit'));
    expect(await screen.findByTestId('import-error')).toBeInTheDocument();
    await user.click(screen.getByTestId('import-mode-urls'));
    expect(screen.queryByTestId('import-error')).not.toBeInTheDocument();
  });

  it('shows the pending skeleton while importing', () => {
    useImportWorkItems.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync,
      isPending: true,
    });
    renderPage();
    expect(screen.getByTestId('import-page')).toBeInTheDocument();
    expect(screen.getByText('Loading')).toBeInTheDocument();
  });
});

describe('ImportPage results', () => {
  const baseItem: WorkItemResponse = {
    id: WORK_ITEM_ID,
    title: 'Imported task',
    origin: 'imported',
    importedVia: 'key',
    status: 'inbox',
    ticketKey: 'PROJ-9',
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };

  it('shows origin badges, readiness and already-in-queue markers', async () => {
    const user = userEvent.setup();
    const studioExisting: WorkItemResponse = {
      ...baseItem,
      id: '22222222-2222-4222-8222-222222222222',
      origin: 'studio',
      ticketKey: 'DEMO-2',
    };
    mutateAsync.mockResolvedValue({
      items: [
        {
          item: baseItem,
          disposition: 'created',
          readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
        },
        {
          item: studioExisting,
          disposition: 'existing',
          readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
        },
      ],
    });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-9');
    await user.click(screen.getByTestId('import-submit'));
    const first = await screen.findByTestId('import-result-PROJ-9');
    expect(within(first).getByTestId('origin-badge')).toHaveTextContent('imported');
    expect(within(first).getByTestId('external-key')).toHaveTextContent('External key: PROJ-9');
    expect(within(first).getByTestId('readiness-report')).toHaveTextContent(/pass/i);
    expect(within(first).getByText('New')).toBeInTheDocument();
    const second = screen.getByTestId('import-result-DEMO-2');
    expect(within(second).getByTestId('origin-badge')).toHaveTextContent('studio');
    expect(within(second).getByText('Already in queue')).toBeInTheDocument();
  });

  it('describes an existing failing ticket by queue state instead of inbox-only wording', async () => {
    const user = userEvent.setup();
    mutateAsync.mockResolvedValue({
      items: [
        {
          item: {
            ...baseItem,
            status: 'planned',
          },
          disposition: 'existing',
          readiness: {
            definitionOfReady: 'fails',
            missing: ['acceptance criteria'],
            blocking: [],
          },
        },
      ],
    });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-9');
    await user.click(screen.getByTestId('import-submit'));
    const card = await screen.findByTestId('import-result-PROJ-9');
    expect(within(card).queryByText(/added to the Inbox/i)).not.toBeInTheDocument();
    expect(within(card).getByText(/already in the queue \(planned\)/i)).toBeInTheDocument();
  });

  it('shows a failing Definition of Ready ticket as added to the inbox with its report', async () => {
    const user = userEvent.setup();
    mutateAsync.mockResolvedValue({
      items: [
        {
          item: baseItem,
          disposition: 'created',
          readiness: {
            definitionOfReady: 'fails',
            missing: ['acceptance criteria'],
            blocking: [],
          },
        },
      ],
    });
    renderPage();
    await user.type(screen.getByTestId('import-input'), 'PROJ-9');
    await user.click(screen.getByTestId('import-submit'));
    const card = await screen.findByTestId('import-result-PROJ-9');
    expect(within(card).getByText(/fail/i)).toBeInTheDocument();
    expect(within(card).getByText('acceptance criteria')).toBeInTheDocument();
    expect(within(card).getByText(/added to the Inbox/i)).toBeInTheDocument();
    expect(within(card).getByText(/Status: inbox/i)).toBeInTheDocument();
  });
});
