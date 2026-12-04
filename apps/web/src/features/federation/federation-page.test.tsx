// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the federation screen. */

import { hashPayload } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canPromote, FederationPage, gateResults } from './federation-page';

const hooks = vi.hoisted(() => ({
  useBrainMounts: vi.fn(),
  useBrainOutbox: vi.fn(),
  useSyncBrainMount: vi.fn(),
  usePromoteBrain: vi.fn(),
  useTeamOutbox: vi.fn(),
  useAdmissionDecisions: vi.fn(),
  useWithdrawTeamOutboxItem: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/federation-v2', () => ({
  useBrainMounts: hooks.useBrainMounts,
  useBrainOutbox: hooks.useBrainOutbox,
  useSyncBrainMount: hooks.useSyncBrainMount,
  usePromoteBrain: hooks.usePromoteBrain,
  useTeamOutbox: hooks.useTeamOutbox,
  useAdmissionDecisions: hooks.useAdmissionDecisions,
  useWithdrawTeamOutboxItem: hooks.useWithdrawTeamOutboxItem,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const promote = vi.fn();
const createApproval = vi.fn();
const sync = vi.fn();

function outboxItem(
  id: string,
  status: string,
  blockedStage: number | null,
): Record<string, unknown> {
  return {
    id,
    scope: 'team:team-alpha',
    unitKey: `unit-${id}`,
    status,
    blockedStage,
    sourceScope: 'personal',
    payloadHash: `sha256:${id === 'ok' ? 'a' : 'b'}`.padEnd(71, '0'),
    createdAt: '2026-01-01T00:00:00Z',
  };
}

function outboxReturn(items: readonly Record<string, unknown>[]): void {
  hooks.useBrainOutbox.mockReturnValue({ data: { items, nextCursor: null }, isLoading: false });
}

function renderPage(): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FederationPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  promote.mockResolvedValue({ promoted: ['unit-ok'], blocked: [] });
  createApproval.mockResolvedValue({ id: 'approval-1' });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApproval });
  hooks.usePromoteBrain.mockReturnValue({ mutateAsync: promote, isPending: false });
  hooks.useSyncBrainMount.mockReturnValue({ mutate: sync, isPending: false, variables: undefined });
  hooks.useBrainMounts.mockReturnValue({
    isLoading: false,
    data: {
      items: [
        {
          id: 'm1',
          scope: 'team:team-alpha',
          url: 'http://127.0.0.1:9',
          mode: 'read_write',
          lastSyncAt: '2026-01-02T00:00:00Z',
          mountedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'm2',
          scope: 'company:acme-co',
          url: 'http://127.0.0.1:9',
          mode: 'read_only_archive',
          lastSyncAt: null,
          mountedAt: '2026-01-01T00:00:00Z',
        },
      ],
      nextCursor: null,
    },
  });
  hooks.useTeamOutbox.mockReturnValue({ isLoading: false, data: { items: [], nextCursor: null } });
  hooks.useAdmissionDecisions.mockReturnValue({
    isLoading: false,
    data: { items: [], nextCursor: null },
  });
  hooks.useWithdrawTeamOutboxItem.mockReturnValue({ mutate: vi.fn() });
  outboxReturn([outboxItem('ok', 'pending', null), outboxItem('bad', 'blocked', 2)]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('FederationPage', () => {
  it('shows mounted brains with their sync state and last sync time', () => {
    renderPage();
    expect(screen.getByTestId('federation-sync-m1')).toHaveTextContent(
      'Last sync 2026-01-02T00:00:00Z',
    );
    expect(screen.getByTestId('federation-sync-m2')).toHaveTextContent('Never synced');
  });

  it('shows the gates in pipeline order with a stage-2 block failing exactly one gate', () => {
    renderPage();
    expect(screen.getByTestId('federation-gate-bad-restricted-lineage')).toHaveTextContent(
      'passed',
    );
    expect(screen.getByTestId('federation-gate-bad-secrets')).toHaveTextContent('failed');
    expect(screen.getByTestId('federation-gate-bad-personal-data')).toHaveTextContent('not run');
    expect(screen.getByTestId('federation-gate-bad-local-paths')).toHaveTextContent('not run');
    expect(screen.getByTestId('federation-gate-ok-secrets')).toHaveTextContent('not run');
    const states = gateResults({
      id: 'x',
      scope: 's',
      unitKey: 'u',
      status: 'blocked',
      blockedStage: 2,
      createdAt: '',
    }).map((result) => result.state);
    expect(states).toEqual(['passed', 'failed', 'not run', 'not run']);
  });

  it('disables promotion when any gate has not passed', () => {
    renderPage();
    expect(screen.getByTestId('federation-promote-bad')).toBeDisabled();
    expect(screen.getByTestId('federation-promote-ok')).toBeEnabled();
    expect(
      canPromote({
        id: 'x',
        scope: 's',
        unitKey: 'u',
        status: 'blocked',
        blockedStage: 1,
        createdAt: '',
      }),
    ).toBe(false);
    expect(
      canPromote({
        id: 'x',
        scope: 's',
        unitKey: 'u',
        status: 'pending',
        blockedStage: null,
        createdAt: '',
      }),
    ).toBe(false);
  });

  it('promotes with an approval id after the confirmation dialog', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('federation-promote-ok'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(dialog).toHaveTextContent('brain.promote');
    expect(promote).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    const payload = {
      entries: [
        {
          unitKey: 'unit-ok',
          fromScope: 'personal',
          toScope: 'team:team-alpha',
          baseRev: 0,
          payloadHash: `sha256:a`.padEnd(71, '0'),
        },
      ],
    };
    await waitFor(() => {
      expect(promote).toHaveBeenCalledWith({
        scope: 'team:team-alpha',
        items: ['unit-ok'],
        baseRev: 0,
        payloadHash: hashPayload(payload),
        approvalId: 'approval-1',
      });
    });
    expect(createApproval).toHaveBeenCalledWith({ action: 'brain.promote', payload });
  });

  it('shows the cross-brain conflict banner when the service reports a conflict', async () => {
    const user = userEvent.setup();
    promote.mockResolvedValue({
      promoted: [],
      blocked: [{ item: 'unit-ok', stage: 3, reason: 'conflict with another brain' }],
    });
    renderPage();
    await user.click(screen.getByTestId('federation-promote-ok'));
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByTestId('federation-conflict')).toBeInTheDocument();
    expect(screen.getByTestId('federation-blocked')).toHaveTextContent('stage 3');
  });

  it('syncs a mounted brain on request', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('federation-sync-button-m1'));
    expect(sync).toHaveBeenCalledWith('m1');
  });
});
