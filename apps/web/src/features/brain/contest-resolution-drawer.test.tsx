// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for one-at-a-time contest resolution. */

import type { Contest } from '@ambrosio/schemas';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContestResolutionDrawer } from './contest-resolution-drawer';

const CONTEST_ID = '11111111-1111-4111-8111-111111111111';
const CHALLENGER_ID = '22222222-2222-4222-8222-222222222222';
const REFINING_ID = '33333333-3333-4333-8333-333333333333';

const hooks = vi.hoisted(() => ({ useResolveContest: vi.fn() }));

vi.mock('../../api/hooks/knowledge', () => hooks);

const resolve = vi.fn();

function contest(status: Contest['status']): Contest {
  return {
    id: CONTEST_ID,
    status,
    unitKey: 'team/retries',
    sides: [
      { kind: 'incumbent', unitRef: 'retries@r3', statement: 'Use fixed delay.' },
      { kind: 'challenger', proposalId: CHALLENGER_ID, statement: 'Use jitter.' },
    ],
    openedAt: '2026-01-01T00:00:00Z',
  };
}

function renderDrawer(status: Contest['status'], onOpenChange = vi.fn()): void {
  render(<ContestResolutionDrawer contest={contest(status)} open onOpenChange={onOpenChange} />);
}

beforeEach(() => {
  resolve.mockResolvedValue({});
  hooks.useResolveContest.mockReturnValue({ mutateAsync: resolve, isPending: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ContestResolutionDrawer', () => {
  it('shows incumbent and challenger side by side', () => {
    renderDrawer('open');
    expect(screen.getByTestId('contest-incumbent')).toHaveTextContent('Use fixed delay.');
    expect(screen.getByTestId('contest-challenger')).toHaveTextContent('Use jitter.');
  });

  it('shows an origin key and authority class badge on both sides', () => {
    const base = contest('open');
    const [incumbent, challenger] = base.sides;
    render(
      <ContestResolutionDrawer
        contest={{
          ...base,
          sides: [
            { ...incumbent, originKey: 'origin-a', authorityClass: 'code' },
            { ...challenger, originKey: 'origin-b', authorityClass: 'document' },
          ] as unknown as Contest['sides'],
        }}
        open
        onOpenChange={vi.fn()}
      />,
    );
    expect(screen.getByTestId('contest-incumbent-origin')).toHaveTextContent('origin-a');
    expect(screen.getByTestId('contest-incumbent-authority')).toHaveTextContent('code');
    expect(screen.getByTestId('contest-challenger-origin')).toHaveTextContent('origin-b');
    expect(screen.getByTestId('contest-challenger-authority')).toHaveTextContent('document');
  });

  it('labels an unknown origin and authority instead of hiding them', () => {
    renderDrawer('open');
    expect(screen.getByTestId('contest-incumbent-origin')).toHaveTextContent('unknown');
    expect(screen.getByTestId('contest-challenger-authority')).toHaveTextContent('unknown');
  });

  it('keeps every action disabled until a reason is given', async () => {
    const user = userEvent.setup();
    renderDrawer('open');
    expect(screen.getByTestId('contest-action-reject')).toBeDisabled();
    await user.type(screen.getByTestId('contest-reason'), 'stronger evidence');
    expect(screen.getByTestId('contest-action-reject')).toBeEnabled();
    expect(screen.getByTestId('contest-action-supersede')).toBeEnabled();
  });

  it('resolves exactly one contest with the chosen decision and basis', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderDrawer('open', onOpenChange);
    await user.selectOptions(screen.getByTestId('contest-basis'), 'authority');
    await user.type(screen.getByTestId('contest-reason'), 'code is authoritative');
    await user.click(screen.getByTestId('contest-action-supersede'));
    await waitFor(() => {
      expect(resolve).toHaveBeenCalledTimes(1);
    });
    expect(resolve).toHaveBeenCalledWith({
      id: CONTEST_ID,
      decision: 'supersede',
      basis: 'authority',
      reason: 'code is authoritative',
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('requires a scope and a refining proposal before coexist is possible', async () => {
    const user = userEvent.setup();
    renderDrawer('open');
    await user.type(screen.getByTestId('contest-reason'), 'both hold');
    expect(screen.getByTestId('contest-action-coexist')).toBeDisabled();
    await user.type(screen.getByTestId('contest-scope'), 'batch jobs');
    expect(screen.getByTestId('contest-action-coexist')).toBeDisabled();
    await user.type(screen.getByTestId('contest-refining-proposal'), REFINING_ID);
    expect(screen.getByTestId('contest-action-coexist')).toBeEnabled();
    await user.click(screen.getByTestId('contest-action-coexist'));
    await waitFor(() => {
      expect(resolve).toHaveBeenCalledTimes(1);
    });
    expect(resolve).toHaveBeenCalledWith({
      id: CONTEST_ID,
      decision: 'coexist',
      basis: 'evidence',
      reason: 'Scope: batch jobs. both hold',
      refiningProposalId: REFINING_ID,
    });
  });

  it('renders a pending contest read-only with the second-origin explanation', () => {
    renderDrawer('pending');
    expect(screen.getByTestId('contest-readonly')).toHaveTextContent('second independent origin');
    expect(screen.queryByTestId('contest-action-reject')).toBeNull();
    expect(screen.queryByTestId('contest-action-supersede')).toBeNull();
    expect(screen.queryByTestId('contest-action-coexist')).toBeNull();
  });

  it('offers no recency or batch action', () => {
    renderDrawer('open');
    expect(screen.queryByText(/newest|recent|all contests/i)).toBeNull();
  });

  it('shows an error and stays open when resolution fails', async () => {
    const user = userEvent.setup();
    resolve.mockRejectedValue({ status: 409, code: 'conflict', title: 'Conflict' });
    const onOpenChange = vi.fn();
    renderDrawer('open', onOpenChange);
    await user.type(screen.getByTestId('contest-reason'), 'because');
    await user.click(screen.getByTestId('contest-action-reject'));
    await waitFor(() => {
      expect(screen.getByTestId('contest-error')).toBeInTheDocument();
    });
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
