// SPDX-License-Identifier: Apache-2.0
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LearningPage } from './learning-page';

const hooks = vi.hoisted(() => ({ useDreamRuns: vi.fn() }));

vi.mock('../../api/hooks/learning', () => ({ useDreamRuns: hooks.useDreamRuns }));
vi.mock('./digests-page', () => ({
  DigestsPage: (): React.JSX.Element => <div data-testid="digests-page" />,
}));
vi.mock('./dream-page', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./dream-page');
  return { ...actual, DreamPage: (): React.JSX.Element => <div data-testid="dream-page" /> };
});
vi.mock('./cards-review', () => ({
  CardsReview: (): React.JSX.Element => <div data-testid="cards-review" />,
}));

function proposal(id: string, riskClass: 'A' | 'B' | 'C' | 'D') {
  return {
    id,
    op: 'ADD' as const,
    riskClass,
    units: ['core/unit-one'],
    evidence: ['evidence'],
    confidence: 0.9,
  };
}

beforeEach(() => {
  hooks.useDreamRuns.mockReturnValue({
    data: {
      pages: [
        {
          items: [
            {
              id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
              status: 'completed',
              startedAt: '2026-01-02T00:00:00Z',
              shadow: false,
              proposals: [proposal('1', 'A'), proposal('2', 'B'), proposal('3', 'B')],
            },
            {
              id: '12121212-1212-4121-8121-121212121212',
              status: 'completed',
              startedAt: '2026-01-01T00:00:00Z',
              shadow: true,
              proposals: [proposal('4', 'D')],
            },
          ],
          nextCursor: null,
        },
      ],
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('LearningPage', () => {
  it('summarises pending proposals by class and ignores shadow runs', () => {
    render(
      <MemoryRouter>
        <LearningPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('learning-pending-B')).toHaveTextContent('Class B: 2');
    expect(screen.getByTestId('learning-pending-C')).toHaveTextContent('Class C: 0');
    expect(screen.getByTestId('learning-pending-D')).toHaveTextContent('Class D: 0');
    expect(screen.getByTestId('learning-pending-auto')).toHaveTextContent('Class A: 1');
  });

  it('switches between the digests, Dream and cards tabs', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <LearningPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('digests-page')).toBeInTheDocument();
    await user.click(screen.getByTestId('learning-tab-dream'));
    expect(await screen.findByTestId('dream-page')).toBeInTheDocument();
    await user.click(screen.getByTestId('learning-tab-cards'));
    expect(await screen.findByTestId('cards-review')).toBeInTheDocument();
  });
});
