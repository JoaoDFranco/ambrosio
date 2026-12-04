// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the agent debate arena. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentDebateArenaPage } from './agent-debate-arena-page';

const hooks = vi.hoisted(() => ({ useDebate: vi.fn(), useRefereeDebate: vi.fn() }));

vi.mock('../../api/hooks/validation-v2', () => hooks);

const ID = '018f0000-0000-7000-8000-000000000001';
const refereeMutate = vi.fn();

function debate(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    specId: 'spec-1',
    version: 1,
    authorFamily: { familyId: 'alpha', kind: 'cloud' },
    criticFamily: { familyId: 'beta', kind: 'cloud' },
    banners: [],
    round: 3,
    status: 'max_rounds',
    turns: [
      { round: 1, side: 'author', text: 'The plan is sound.', truncated: false, critiqueId: null },
      { round: 1, side: 'refuter', text: 'It skips rollback.', truncated: false, critiqueId: 'k1' },
      { round: 2, side: 'author', text: 'Rollback is manual.', truncated: true, critiqueId: null },
    ],
    critiques: [{ id: 'k1', text: 'No rollback step', status: 'open', reason: null }],
    suppressedCritiques: 2,
    ...overrides,
  };
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={[`/ws/demo/debates/${ID}`]}>
      <Routes>
        <Route path="/ws/:slug/debates/:id" element={<AgentDebateArenaPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useDebate.mockReturnValue({ isLoading: false, isError: false, data: debate() });
  hooks.useRefereeDebate.mockReturnValue({ isPending: false, mutate: refereeMutate });
  refereeMutate.mockImplementation((_input: unknown, options: { onSuccess: () => void }) => {
    options.onSuccess();
  });
});

describe('AgentDebateArenaPage', () => {
  it('shows the round counter and the stop reason after three rounds', () => {
    renderPage();
    expect(screen.getByTestId('debate-round')).toHaveTextContent('Round 3 of 3');
    expect(screen.getByTestId('debate-stop-reason')).toHaveTextContent('stopped after 3 rounds');
  });

  it('shows both families and each turn with its word count', () => {
    renderPage();
    expect(screen.getByTestId('debate-author-family')).toHaveTextContent('alpha');
    expect(screen.getByTestId('debate-refuter-family')).toHaveTextContent('beta');
    expect(screen.getByTestId('debate-turn-1')).toHaveTextContent('4 / 90 words');
    expect(screen.getByTestId('debate-turn-2')).toHaveTextContent('Cites critique k1');
  });

  it('warns when both sides use the same model family', () => {
    hooks.useDebate.mockReturnValue({
      isLoading: false,
      isError: false,
      data: debate({ criticFamily: { familyId: 'alpha', kind: 'cloud' } }),
    });
    renderPage();
    expect(screen.getByTestId('debate-same-family')).toBeInTheDocument();
  });

  it('explains a turn that reached the word limit while the debate is open', () => {
    hooks.useDebate.mockReturnValue({
      isLoading: false,
      isError: false,
      data: debate({ status: 'open', round: 2 }),
    });
    renderPage();
    expect(screen.getByTestId('debate-stop-reason')).toHaveTextContent('90 word limit');
  });

  it.each(['agree_with_refuter', 'dismiss_critique', 'turn_into_hard_constraint'] as const)(
    'sends the %s referee decision with the note',
    async (action) => {
      renderPage();
      await userEvent.type(screen.getByTestId('debate-referee-reason'), 'Because');
      await userEvent.click(screen.getByTestId(`debate-referee-${action}`));
      expect(refereeMutate).toHaveBeenCalledWith(
        { id: ID, request: { critiqueId: 'k1', action, reason: 'Because' } },
        expect.anything(),
      );
      expect(screen.getByTestId('debate-status')).toHaveTextContent('Recorded');
    },
  );

  it('offers no referee actions once every critique is decided', () => {
    hooks.useDebate.mockReturnValue({
      isLoading: false,
      isError: false,
      data: debate({
        critiques: [{ id: 'k1', text: 'No rollback step', status: 'agreed', reason: null }],
      }),
    });
    renderPage();
    expect(screen.queryByTestId('debate-referee-agree_with_refuter')).toBeNull();
  });

  it('shows a readable label for a critique settled as a hard constraint', () => {
    hooks.useDebate.mockReturnValue({
      isLoading: false,
      isError: false,
      data: debate({
        critiques: [
          { id: 'k1', text: 'No rollback step', status: 'hard_constraint', reason: null },
        ],
      }),
    });
    renderPage();
    expect(screen.getByText('Hard constraint')).toBeInTheDocument();
    expect(screen.queryByText('hard_constraint')).toBeNull();
  });
});
