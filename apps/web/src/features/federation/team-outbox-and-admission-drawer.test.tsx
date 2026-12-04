// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the team outbox and admission drawer. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeamOutboxAndAdmissionDrawer } from './team-outbox-and-admission-drawer';

const hooks = vi.hoisted(() => ({
  useTeamOutbox: vi.fn(),
  useAdmissionDecisions: vi.fn(),
  useWithdrawTeamOutboxItem: vi.fn(),
  usePromoteBrain: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/federation-v2', () => hooks);
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const withdraw = vi.fn();
const HASH = `sha256:${'b'.repeat(64)}`;

function renderDrawer(client = new QueryClient()): void {
  render(
    <QueryClientProvider client={client}>
      <TeamOutboxAndAdmissionDrawer open onOpenChange={vi.fn()} baseRev={2} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: vi.fn() });
  hooks.usePromoteBrain.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  hooks.useWithdrawTeamOutboxItem.mockReturnValue({ mutate: withdraw });
  hooks.useTeamOutbox.mockReturnValue({
    isLoading: false,
    data: {
      items: [
        {
          id: 'o1',
          scope: 'team:team-alpha',
          unitKey: 'unit-1',
          status: 'pending',
          blockedStage: null,
          sourceScope: 'personal',
          payloadHash: HASH,
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'o2',
          scope: 'team:team-beta',
          unitKey: 'unit-2',
          status: 'pending',
          blockedStage: null,
          sourceScope: 'personal',
          payloadHash: HASH,
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      nextCursor: null,
    },
  });
  hooks.useAdmissionDecisions.mockReturnValue({
    isLoading: false,
    data: {
      items: [
        {
          id: 'd1',
          horizon: 'team',
          scope: 'team:team-alpha',
          candidateSha256: HASH,
          stage0Verdict: 'rejected_firewall',
          contentCategory: 'credentials',
          score: 0.42,
          admitted: false,
          blockingStage: 0,
          decidedAt: '2026-01-01T00:00:00Z',
          statement: 'must never be shown',
        },
      ],
      nextCursor: null,
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('TeamOutboxAndAdmissionDrawer', () => {
  it('renders admission rows with the candidate hash, categorical verdicts and numeric scores only', () => {
    renderDrawer();
    const row = screen.getByTestId('admission-row-d1');
    expect(row).toHaveTextContent(HASH);
    expect(row).toHaveTextContent('rejected_firewall');
    expect(row).toHaveTextContent('credentials');
    expect(row).toHaveTextContent('0.42');
    expect(row).toHaveTextContent('rejected at stage 0');
    expect(row).not.toHaveTextContent('must never be shown');
  });

  it('groups staged outbox cards per team and shows the payload hash to sign off', () => {
    renderDrawer();
    expect(screen.getByTestId('outbox-team-team:team-alpha')).toHaveTextContent('unit-1');
    expect(screen.getByTestId('outbox-team-team:team-beta')).toHaveTextContent('unit-2');
    expect(screen.getByTestId('outbox-hash-o1')).toHaveTextContent(HASH);
  });

  it('opens the approval confirmation when signing off an item', async () => {
    const user = userEvent.setup();
    renderDrawer();
    await user.click(screen.getByTestId('outbox-signoff-o1'));
    expect(await screen.findByTestId('confirm-write-dialog')).toHaveTextContent('brain.promote');
    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent(HASH.slice(0, 20));
  });

  it('withdraws a staged item', async () => {
    const user = userEvent.setup();
    renderDrawer();
    await user.click(screen.getByTestId('outbox-withdraw-o2'));
    expect(withdraw).toHaveBeenCalledWith('o2');
  });

  it('forgets cached federation data when an ephemeral session closes', async () => {
    const user = userEvent.setup();
    const client = new QueryClient();
    client.setQueryData(['federation', 'teamOutbox'], { items: [] });
    renderDrawer(client);
    await user.click(screen.getByRole('switch', { name: 'Ephemeral session' }));
    expect(screen.getByTestId('admission-ephemeral-note')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(client.getQueryData(['federation', 'teamOutbox'])).toBeUndefined();
  });
});
