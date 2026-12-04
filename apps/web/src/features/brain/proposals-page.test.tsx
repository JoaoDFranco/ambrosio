// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for proposal review, exact accept and batch accept. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProposalsPage } from './proposals-page';

const HASH = `sha256:${'b'.repeat(64)}`;
const HASH_TWO = `sha256:${'c'.repeat(64)}`;

const hooks = vi.hoisted(() => ({
  useProposals: vi.fn(),
  useContests: vi.fn(),
  useDecideProposal: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => hooks);
vi.mock('./contest-resolution-drawer', () => ({
  ContestResolutionDrawer: () => null,
}));

const decide = vi.fn();
const refetch = vi.fn();

function proposal(id: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    proposal: {
      kind: 'ku_update',
      target: `team/${id}`,
      rationale: `why ${id}`,
      evidence: [{ kind: 'code', refs: ['src/a.ts'] }],
      status: 'open',
      ...extra,
    },
  };
}

function load(items: readonly Record<string, unknown>[]): void {
  hooks.useProposals.mockReturnValue({
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
    refetch,
  });
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <ProposalsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  decide.mockResolvedValue({});
  refetch.mockResolvedValue({});
  hooks.useDecideProposal.mockReturnValue({ mutateAsync: decide, isPending: false });
  hooks.useContests.mockReturnValue({ data: { pages: [{ items: [], nextCursor: null }] } });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ProposalsPage', () => {
  it('sends the base revision and payload hash from the proposal on accept', async () => {
    const user = userEvent.setup();
    load([proposal('p1', { op: 'UPDATE', baseRev: 3, payloadHash: HASH })]);
    renderPage();
    await user.click(screen.getByTestId('proposal-accept-p1'));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({
      id: 'p1',
      decision: 'accept',
      baseRev: 3,
      payloadHash: HASH,
    });
  });

  it('asks for another review on a base revision conflict and refetches without a second write', async () => {
    const user = userEvent.setup();
    decide.mockRejectedValue({
      status: 409,
      code: 'base_revision_changed',
      title: 'Base revision changed',
    });
    load([proposal('p1', { op: 'UPDATE', baseRev: 3, payloadHash: HASH })]);
    renderPage();
    await user.click(screen.getByTestId('proposal-accept-p1'));
    await waitFor(() => {
      expect(screen.getByTestId('proposal-notice-p1')).toHaveTextContent(
        'This proposal changed, review it again.',
      );
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('asks for another review on a payload hash conflict and refetches without a second write', async () => {
    const user = userEvent.setup();
    decide.mockRejectedValue({ status: 409, code: 'payload_hash_mismatch', title: 'Payload hash mismatch' });
    load([proposal('p1', { op: 'UPDATE', baseRev: 3, payloadHash: HASH })]);
    renderPage();
    await user.click(screen.getByTestId('proposal-accept-p1'));
    await waitFor(() => {
      expect(screen.getByTestId('proposal-notice-p1')).toHaveTextContent(
        'This proposal changed, review it again.',
      );
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('sends the base revision and payload hash on reject', async () => {
    const user = userEvent.setup();
    load([proposal('p1', { op: 'UPDATE', baseRev: 3, payloadHash: HASH })]);
    renderPage();
    await user.click(screen.getByTestId('proposal-reject-p1'));
    expect(decide).toHaveBeenCalledWith({
      id: 'p1',
      decision: 'reject',
      baseRev: 3,
      payloadHash: HASH,
    });
  });

  it('refetches on a conflicting reject and makes no second write', async () => {
    const user = userEvent.setup();
    decide.mockRejectedValue({ status: 409, code: 'base_revision_changed', title: 'Changed' });
    load([proposal('p1', { op: 'UPDATE', baseRev: 3, payloadHash: HASH })]);
    renderPage();
    await user.click(screen.getByTestId('proposal-reject-p1'));
    await waitFor(() => {
      expect(screen.getByTestId('proposal-notice-p1')).toBeInTheDocument();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('disables reject when the proposal carries no binding', () => {
    load([proposal('p1', { op: 'UPDATE' })]);
    renderPage();
    expect(screen.getByTestId('proposal-reject-p1')).toBeDisabled();
  });

  it('lists pending contests with a view action', () => {
    hooks.useContests.mockImplementation((params: { status: string }) => ({
      data: {
        pages: [
          {
            items:
              params.status === 'pending'
                ? [
                    {
                      id: 'c-pending',
                      status: 'pending',
                      unitKey: 'team/retries',
                      sides: [],
                      openedAt: '2026-01-01T00:00:00Z',
                    },
                  ]
                : [],
            nextCursor: null,
          },
        ],
      },
    }));
    load([]);
    renderPage();
    expect(screen.getByTestId('contest-open-c-pending')).toHaveTextContent('View');
  });

  it('disables accept when the proposal carries no binding', () => {
    load([proposal('p1', { op: 'UPDATE' })]);
    renderPage();
    expect(screen.getByTestId('proposal-accept-p1')).toBeDisabled();
  });

  it('offers batch selection only for low-risk additions, never contest or supersede', () => {
    load([
      proposal('add', { op: 'ADD', riskClass: 'A', baseRev: 0, payloadHash: HASH }),
      proposal('contest', { op: 'CONTEST', baseRev: 2, payloadHash: HASH }),
      proposal('supersede', { op: 'SUPERSEDE', baseRev: 2, payloadHash: HASH }),
      proposal('risky', { op: 'ADD', riskClass: 'D', baseRev: 0, payloadHash: HASH }),
      proposal('unrated', { op: 'ADD', baseRev: 0, payloadHash: HASH }),
    ]);
    renderPage();
    expect(screen.getByTestId('proposal-select-add')).toBeInTheDocument();
    expect(screen.queryByTestId('proposal-select-contest')).toBeNull();
    expect(screen.queryByTestId('proposal-select-supersede')).toBeNull();
    expect(screen.queryByTestId('proposal-select-risky')).toBeNull();
    expect(screen.queryByTestId('proposal-select-unrated')).toBeNull();
  });

  it('accepts each selected addition with its own payload hash', async () => {
    const user = userEvent.setup();
    load([
      proposal('a1', { op: 'ADD', riskClass: 'A', baseRev: 0, payloadHash: HASH }),
      proposal('a2', { op: 'CORROBORATE', riskClass: 'B', baseRev: 5, payloadHash: HASH_TWO }),
    ]);
    renderPage();
    await user.click(screen.getByTestId('proposal-select-a1'));
    await user.click(screen.getByTestId('proposal-select-a2'));
    await user.click(screen.getByTestId('proposals-batch-accept'));
    await waitFor(() => {
      expect(decide).toHaveBeenCalledTimes(2);
    });
    expect(decide).toHaveBeenNthCalledWith(1, {
      id: 'a1',
      decision: 'accept',
      baseRev: 0,
      payloadHash: HASH,
    });
    expect(decide).toHaveBeenNthCalledWith(2, {
      id: 'a2',
      decision: 'accept',
      baseRev: 5,
      payloadHash: HASH_TWO,
    });
  });

  it('shows the operation badge and rationale for each proposal', () => {
    load([proposal('p9', { op: 'SUPERSEDE', baseRev: 1, payloadHash: HASH })]);
    renderPage();
    expect(screen.getByTestId('proposal-op-p9')).toHaveTextContent('SUPERSEDE');
    expect(screen.getByText('why p9')).toBeInTheDocument();
  });
});
