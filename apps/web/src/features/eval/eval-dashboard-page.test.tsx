// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the evaluation dashboard. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EvalDashboardPage } from './eval-dashboard-page';

const hooks = vi.hoisted(() => ({
  useEvalRun: vi.fn(),
  useGoldenQuestions: vi.fn(),
  useStartEvalBaseline: vi.fn(),
  useStartEvalRun: vi.fn(),
}));

vi.mock('../../api/hooks/eval-v2', () => hooks);

const RUN_ID = '018f0000-0000-7000-8000-000000000001';
const baselineMutate = vi.fn();
const runMutate = vi.fn();

const run = {
  id: RUN_ID,
  kind: 'baseline',
  status: 'completed',
  startedAt: '2026-01-01T00:00:00Z',
  completedAt: '2026-01-01T00:10:00Z',
  metrics: [
    { arm: 'no-memory', stratum: 'current', numerator: 3, denominator: 10, accuracy: 0.3 },
    { arm: 'treatment', stratum: 'current', numerator: 8, denominator: 10, accuracy: 0.8 },
    { arm: 'treatment', stratum: 'abstention', numerator: 5, denominator: 6, accuracy: 0.83 },
  ],
  failureLabels: [
    { label: 'retrieval-miss', count: 4 },
    { label: 'reading-miss', count: 2 },
  ],
  continual: { acc: 0.5, bwt: null, fwt: 0.1 },
};

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useEvalRun.mockReturnValue({ isLoading: false, isError: false, data: run });
  hooks.useGoldenQuestions.mockReturnValue({
    isError: false,
    data: {
      items: [{ id: 'q1', stratum: 'lure', question: 'Which key is flaky?' }],
      nextCursor: null,
    },
  });
  hooks.useStartEvalBaseline.mockReturnValue({ isPending: false, mutate: baselineMutate });
  hooks.useStartEvalRun.mockReturnValue({ isPending: false, mutate: runMutate });
});

function renderPage(entry = `/?run=${RUN_ID}`): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <EvalDashboardPage />
    </MemoryRouter>,
  );
}

describe('EvalDashboardPage', () => {
  it('renders numerator over denominator in each stratum and arm cell', () => {
    renderPage();
    expect(screen.getByTestId('eval-cell-current-no-memory')).toHaveTextContent('3/10');
    expect(screen.getByTestId('eval-cell-current-treatment')).toHaveTextContent('8/10');
    expect(screen.getByTestId('eval-cell-abstention-treatment')).toHaveTextContent('5/6');
    expect(screen.getByTestId('eval-cell-abstention-no-memory')).toHaveTextContent('n/a');
  });

  it('separates retrieval misses from reading misses', () => {
    renderPage();
    expect(screen.getByTestId('eval-miss-retrieval-miss')).toHaveTextContent('Retrieval misses: 4');
    expect(screen.getByTestId('eval-miss-reading-miss')).toHaveTextContent('Reading misses: 2');
  });

  it('lists quarantined questions', () => {
    renderPage();
    expect(screen.getByTestId('eval-quarantined-q1')).toHaveTextContent('Which key is flaky?');
  });

  it('starts a baseline run and announces it', async () => {
    baselineMutate.mockImplementation(
      (_request: unknown, options: { onSuccess: (value: unknown) => void }) => {
        options.onSuccess({ ...run, status: 'queued' });
      },
    );
    renderPage();
    await userEvent.click(screen.getByTestId('eval-start-baseline'));
    expect(baselineMutate).toHaveBeenCalledWith({}, expect.anything());
    expect(screen.getByTestId('eval-status')).toHaveTextContent('baseline is queued');
  });

  it('starts a gate run as a full evaluation', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('eval-start-gate'));
    expect(runMutate).toHaveBeenCalledWith({ kind: 'full' }, expect.anything());
  });

  it('asks the user to start a run when none is selected', () => {
    hooks.useEvalRun.mockReturnValue({ isLoading: false, isError: false, data: undefined });
    renderPage('/');
    expect(screen.getByText('No evaluation run selected')).toBeInTheDocument();
  });
});
