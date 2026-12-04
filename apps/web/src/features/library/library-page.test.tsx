// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the library shelves and project mounts. */

import { BOOK_SHELVES } from '@ambrosio/schemas';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LibraryPage } from './library-page';
import { shelfKey } from './shelf-key';

const hooks = vi.hoisted(() => ({
  useLibraryBooks: vi.fn(),
  useMountProjectBook: vi.fn(),
  useProjects: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => ({
  useLibraryBooks: hooks.useLibraryBooks,
  useMountProjectBook: hooks.useMountProjectBook,
}));
vi.mock('../../api/hooks/projects', () => ({ useProjects: hooks.useProjects }));
vi.mock('./book-reader-pane', () => ({ BookReaderPane: () => <div data-testid="book-reader" /> }));

const mount = vi.fn();

const book = {
  key: 'team/runbook',
  title: 'On-call runbook',
  kind: 'runbook',
  shelf: 'Runbooks & Ops',
  collections: ['ops'],
  tags: ['oncall'],
  updatedAt: '2026-01-01T00:00:00Z',
};

function renderPage(): void {
  render(
    <MemoryRouter>
      <LibraryPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mount.mockResolvedValue({});
  hooks.useLibraryBooks.mockReturnValue({
    data: { pages: [{ items: [book], nextCursor: null }] },
    isLoading: false,
    isError: false,
  });
  hooks.useMountProjectBook.mockReturnValue({ mutateAsync: mount, isPending: false });
  hooks.useProjects.mockReturnValue({
    data: { items: [{ id: 'p1', slug: 'demo', title: 'Demo project' }] },
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('LibraryPage', () => {
  it('renders one tab per shelf from the schema', () => {
    renderPage();
    for (const shelf of BOOK_SHELVES) {
      expect(screen.getByTestId(`library-shelf-${shelfKey(shelf)}`)).toBeInTheDocument();
    }
    expect(BOOK_SHELVES).toHaveLength(6);
  });

  it('queries the chosen shelf and shows book cards', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId(`library-shelf-${shelfKey('Runbooks & Ops')}`));
    const params = hooks.useLibraryBooks.mock.calls.at(-1)?.[0] as { shelf?: string };
    expect(params.shelf).toBe('Runbooks & Ops');
    expect(screen.getByTestId('library-book-team/runbook')).toHaveTextContent('On-call runbook');
  });

  it('offers collection and tag filters built from the loaded books', () => {
    renderPage();
    expect(screen.getByTestId('library-filter-collection')).toHaveTextContent('ops');
    expect(screen.getByTestId('library-filter-tag')).toHaveTextContent('oncall');
  });

  it('mounts a book on a chosen project as a reference with the chosen access', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('library-mount-team/runbook'));
    expect(screen.getByTestId('library-mount-dialog')).toHaveTextContent('reference');
    expect(screen.getByTestId('library-mount-confirm')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('library-mount-project'), 'demo');
    await user.selectOptions(screen.getByTestId('library-mount-access'), 'read_write');
    await user.click(screen.getByTestId('library-mount-confirm'));
    await waitFor(() => {
      expect(mount).toHaveBeenCalledWith({
        slug: 'demo',
        key: 'team/runbook',
        access: 'read_write',
      });
    });
  });

  it('shows an empty shelf state without books', () => {
    hooks.useLibraryBooks.mockReturnValue({
      data: { pages: [{ items: [], nextCursor: null }] },
      isLoading: false,
      isError: false,
    });
    renderPage();
    expect(screen.getByText('Empty shelf')).toBeInTheDocument();
  });
});
