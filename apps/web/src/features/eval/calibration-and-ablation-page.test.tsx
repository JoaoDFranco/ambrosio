// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the calibration and ablation page. */

import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CalibrationAndAblationPage } from './calibration-and-ablation-page';

const hooks = vi.hoisted(() => ({ useCalibration: vi.fn(), useEvalRun: vi.fn() }));

vi.mock('../../api/hooks/eval-v2', () => hooks);

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useCalibration.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    data: {
      flavours: [
        {
          flavour: 'support',
          brier: 0.123,
          reliability: [
            { lower: 0, upper: 0.5, predicted: 0.3, observed: 0.25, count: 8 },
            { lower: 0.5, upper: 1, predicted: 0.8, observed: 0.9, count: 12 },
          ],
        },
      ],
    },
  });
  hooks.useEvalRun.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      metrics: [
        { arm: 'no-memory', stratum: 'current', numerator: 2, denominator: 10, accuracy: 0.2 },
        { arm: 'qmd', stratum: 'current', numerator: 5, denominator: 10, accuracy: 0.5 },
        { arm: 'treatment', stratum: 'current', numerator: 8, denominator: 10, accuracy: 0.8 },
      ],
    },
  });
});

function renderPage(entry = '/?run=r1'): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <CalibrationAndAblationPage />
    </MemoryRouter>,
  );
}

describe('CalibrationAndAblationPage', () => {
  it('draws a reliability diagram with a title', () => {
    renderPage();
    const svg = screen.getByTestId('reliability-svg-support');
    expect(svg.querySelector('title')).toHaveTextContent('Reliability diagram for support');
    expect(svg).toHaveAttribute('role', 'img');
  });

  it('offers the same bins as a data table', () => {
    renderPage();
    const table = screen.getByTestId('reliability-table-support');
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('90.0%')).toBeInTheDocument();
  });

  it('shows the Brier score', () => {
    renderPage();
    expect(screen.getByTestId('brier-support')).toHaveTextContent('0.123');
  });

  it('lists cumulative ablation deltas against the first arm', () => {
    renderPage();
    expect(screen.getByTestId('ablation-row-no-memory')).toHaveTextContent('baseline');
    expect(screen.getByTestId('ablation-row-qmd')).toHaveTextContent('+30.0 points');
    expect(screen.getByTestId('ablation-row-treatment')).toHaveTextContent('+60.0 points');
  });

  it('explains how to see ablation when no run is named', () => {
    hooks.useEvalRun.mockReturnValue({ isLoading: false, isError: false, data: undefined });
    renderPage('/');
    expect(screen.getByText(/Open this page with a run/)).toBeInTheDocument();
  });
});
