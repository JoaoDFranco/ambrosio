// SPDX-License-Identifier: Apache-2.0
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DreamPage, groupProposals } from './dream-page';

const hooks = vi.hoisted(() => ({ useDreamRuns: vi.fn() }));

vi.mock('../../api/hooks/learning', () => ({ useDreamRuns: hooks.useDreamRuns }));
vi.mock('../brain/dream-runner-bar', () => ({
  DreamRunnerBar: (): React.JSX.Element => <div data-testid="dream-runner-bar" />,
}));

const RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHADOW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function proposal(id: string, riskClass: 'A' | 'B' | 'C' | 'D') {
  return {
    id,
    op: 'UPDATE' as const,
    riskClass,
    units: [`core/unit-${id}`],
    evidence: ['evidence'],
    confidence: 0.8,
  };
}

function mockRuns(items: readonly unknown[]): void {
  hooks.useDreamRuns.mockReturnValue({
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
  });
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <DreamPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mockRuns([
    {
      id: RUN_ID,
      status: 'completed',
      startedAt: '2026-01-02T01:00:00Z',
      mode: 'cloud_worker',
      shadow: false,
      checkpoints: [1, 2, 3, 4, 5, 6].map((stage) => ({
        stage,
        committedAt: '2026-01-02T01:05:00Z',
      })),
      proposals: [proposal('a1', 'A'), proposal('b1', 'B'), proposal('d1', 'D')],
    },
    {
      id: SHADOW_ID,
      status: 'completed',
      startedAt: '2026-01-01T01:00:00Z',
      mode: 'wake_catchup',
      shadow: true,
      checkpoints: [],
      proposals: [proposal('s1', 'B')],
    },
  ]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DreamPage', () => {
  it('reuses the runner bar above the run history', () => {
    renderPage();
    expect(screen.getByTestId('dream-runner-bar')).toBeInTheDocument();
  });

  it('lists a checkpoint row for each of the seven stages', () => {
    renderPage();
    for (let stage = 1; stage <= 7; stage += 1) {
      expect(screen.getByTestId(`dream-checkpoint-${RUN_ID}-${stage}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId(`dream-checkpoint-${RUN_ID}-3`)).toHaveAttribute(
      'data-state',
      'committed',
    );
    expect(screen.getByTestId(`dream-checkpoint-${RUN_ID}-7`)).toHaveAttribute(
      'data-state',
      'pending',
    );
  });

  it('labels each run with its mode', () => {
    renderPage();
    expect(screen.getByTestId(`dream-run-mode-${RUN_ID}`)).toHaveTextContent('Cloud worker');
    expect(screen.getByTestId(`dream-run-mode-${SHADOW_ID}`)).toHaveTextContent('Wake catch-up');
  });

  it('groups proposals by class with class A as log only and the rest needing review', () => {
    renderPage();
    expect(screen.getByTestId(`dream-class-${RUN_ID}-A`)).toHaveTextContent('automatic, log only');
    expect(screen.getByTestId(`dream-class-${RUN_ID}-B`)).toHaveTextContent('needs review');
    expect(screen.getByTestId(`dream-class-${RUN_ID}-D`)).toHaveTextContent('needs review');
    expect(screen.queryByTestId(`dream-review-${RUN_ID}-A`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`dream-review-${RUN_ID}-B`)).toBeInTheDocument();
  });

  it('marks a shadow run as having nothing to approve and offers no review link', () => {
    renderPage();
    expect(screen.getByTestId(`dream-run-shadow-${SHADOW_ID}`)).toHaveTextContent(
      'shadow, nothing to approve',
    );
    expect(screen.queryByTestId(`dream-review-${SHADOW_ID}-B`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`dream-run-shadow-${RUN_ID}`)).not.toBeInTheDocument();
  });

  it('groups proposals into all four risk classes', () => {
    const groups = groupProposals([proposal('x', 'C')]);
    expect([...groups.keys()]).toEqual(['A', 'B', 'C', 'D']);
    expect(groups.get('C')).toHaveLength(1);
  });
});
