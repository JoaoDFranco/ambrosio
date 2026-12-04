// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the transfer book studio. */

import { hashPayload } from '@ambrosio/kernel';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiError } from '../../api/errors';
import { TransferBookStudioPage } from './transfer-book-studio-page';

const hooks = vi.hoisted(() => ({
  useTransferBook: vi.fn(),
  useVerifyTransferBook: vi.fn(),
  useInjectTransferBook: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/federation-v2', () => ({
  useTransferBook: hooks.useTransferBook,
  useVerifyTransferBook: hooks.useVerifyTransferBook,
  useInjectTransferBook: hooks.useInjectTransferBook,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));
vi.mock('../library/book-reader-pane', () => ({
  BookReaderPane: ({ bookKey }: { bookKey: string }) => (
    <div data-testid="book-reader">{bookKey}</div>
  ),
}));

const BOOK_ID = '018f1234-5678-7890-abcd-ef1234567890';
const BOOK_SHA = `sha256:${'c'.repeat(64)}`;
const inject = vi.fn();
const verify = vi.fn();

function renderPage(
  badges?: Record<string, 'ADD' | 'DUPLICATE' | 'CORROBORATE' | 'CONTEST'>,
): void {
  render(
    <MemoryRouter initialEntries={[`/federation/transfer/${BOOK_ID}`]}>
      <Routes>
        <Route
          path="/federation/transfer/:bookId"
          element={
            <TransferBookStudioPage {...(badges === undefined ? {} : { targetBadges: badges })} />
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

async function confirmWithRev(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByTestId('transfer-unit-team/runbook@r2-inject'));
  await user.clear(screen.getByTestId('transfer-base-rev'));
  await user.type(screen.getByTestId('transfer-base-rev'), '7');
  await user.click(screen.getByTestId('transfer-create-changeset'));
  await user.click(await screen.findByRole('button', { name: 'Confirm' }));
}

beforeEach(() => {
  inject.mockResolvedValue({
    id: BOOK_ID,
    mode: 'team_to_team_inject',
    changesetId: 'cs-1',
    promoted: [],
    blocked: [],
  });
  hooks.useInjectTransferBook.mockReturnValue({ mutateAsync: inject, isPending: false });
  hooks.useVerifyTransferBook.mockReturnValue({
    mutate: verify,
    isPending: false,
    data: undefined,
  });
  hooks.useCreateApproval.mockReturnValue({
    mutateAsync: vi.fn().mockResolvedValue({ id: 'approval-9' }),
  });
  hooks.useTransferBook.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      id: BOOK_ID,
      sourceBrain: 'team:team-alpha',
      targetBrain: 'team:team-beta',
      mode: 'team_to_team_inject',
      topic: 'Deploy safety',
      bookSlug: 'deploy-safety',
      bookAstSha256: BOOK_SHA,
      status: 'verified',
      citedUnitRevs: ['team/runbook@r2', 'team/rollback@r1'],
      createdAt: '2026-01-01T00:00:00Z',
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('TransferBookStudioPage', () => {
  it('reads the book and shows the transfer mode and brains', () => {
    renderPage();
    expect(screen.getByTestId('book-reader')).toHaveTextContent('deploy-safety');
    expect(screen.getByTestId('transfer-mode')).toHaveValue('team_to_team_inject');
    expect(screen.getByTestId('transfer-studio')).toHaveTextContent('team:team-beta');
  });

  it('offers inject, skip and adapt toggles per unit and shows target badges', () => {
    renderPage({ 'team/runbook@r2': 'CONTEST' });
    for (const choice of ['inject', 'skip', 'adapt']) {
      expect(screen.getByTestId(`transfer-unit-team/rollback@r1-${choice}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('transfer-badge-team/runbook@r2')).toHaveTextContent('CONTEST');
  });

  it('keeps changeset creation disabled until a unit is chosen', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('transfer-create-changeset')).toBeDisabled();
    await user.click(screen.getByTestId('transfer-unit-team/runbook@r2-adapt'));
    expect(screen.getByTestId('transfer-create-changeset')).toBeEnabled();
  });

  it('sends the reviewed book hash, base revision, payload hash and approval id', async () => {
    const user = userEvent.setup();
    renderPage();
    await confirmWithRev(user);
    const payload = { transferId: BOOK_ID, bookAstSha256: BOOK_SHA, baseRev: 7 };
    await waitFor(() => {
      expect(inject).toHaveBeenCalledWith({
        id: BOOK_ID,
        request: {
          bookAstSha256: BOOK_SHA,
          baseRev: 7,
          payloadHash: hashPayload(payload),
          approvalId: 'approval-9',
        },
      });
    });
    const body = inject.mock.calls[0]?.[0] as { request: Record<string, unknown> };
    expect(Object.keys(body.request).sort()).toEqual([
      'approvalId',
      'baseRev',
      'bookAstSha256',
      'payloadHash',
    ]);
    expect(await screen.findByTestId('transfer-result')).toHaveTextContent('cs-1');
  });

  it('asks for re-review when the service answers 409', async () => {
    const user = userEvent.setup();
    const conflict: ApiError = { status: 409, code: 'conflict', title: 'Book changed' };
    inject.mockRejectedValue(conflict);
    renderPage();
    await confirmWithRev(user);
    expect(await screen.findByTestId('transfer-rereview')).toHaveTextContent(
      'review your choices again',
    );
    expect(screen.queryByTestId('transfer-error')).not.toBeInTheDocument();
  });

  it('lists verification failures in the unknown-unknowns rail', () => {
    hooks.useVerifyTransferBook.mockReturnValue({
      mutate: verify,
      isPending: false,
      data: {
        id: BOOK_ID,
        bookAstSha256: BOOK_SHA,
        verified: false,
        paragraphCount: 3,
        failures: [{ paragraphId: 'p2', reason: 'uncited', citation: null }],
      },
    });
    renderPage();
    expect(screen.getByTestId('transfer-gaps')).toHaveTextContent('p2: uncited');
  });
});
