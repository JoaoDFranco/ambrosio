// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the models screen: job routing, harness list and bake-off gate. */

import type { LocalModelBakeoffResult } from '@ambrosio/schemas';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelsPage, assignedTierOf, precisionGate } from './models-page';

const useModels = vi.hoisted(() => vi.fn());
const useSettings = vi.hoisted(() => vi.fn());
const useStartBakeoff = vi.hoisted(() => vi.fn());
const useLocalModels = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({ useModels, useSettings, useStartBakeoff }));
vi.mock('../../api/hooks/admin', () => ({ useLocalModels }));

const mutate = vi.fn();

const profiles = {
  jobs: {
    decision: { provider: 'local', model: 'qwen-small', modelClass: 'fast-worker' },
    summary: { provider: 'cursor', modelClass: 'deep-reasoner' },
    judge: { provider: 'api', model: 'judge-1', enabled: false },
  },
  dataPolicy: { allowCode: false, allowedClassifications: ['public'], neverSend: [] },
  providers: {},
};

const localProfile = { id: 'p1', assignedTier: 'L2', jobs: ['decision'] };

function result(overrides: Partial<LocalModelBakeoffResult>): LocalModelBakeoffResult {
  return {
    profileId: 'p1',
    job: 'decision',
    schemaAdherence: 0.99,
    citationFaithfulness: 0.98,
    p95LatencyMs: 800,
    peakRamGb: null,
    passed: true,
    ...overrides,
  };
}

function renderPage(results: readonly LocalModelBakeoffResult[] = []): void {
  render(
    <MemoryRouter>
      <ModelsPage bakeoffResults={results} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  useModels.mockReturnValue({ data: { profiles }, isLoading: false, isError: false });
  useSettings.mockReturnValue({
    data: { values: { 'harness.allowed': ['claude-code', 'codex'] } },
  });
  useLocalModels.mockReturnValue({ data: { items: [localProfile] } });
  useStartBakeoff.mockReturnValue({ mutate, isPending: false, error: null, data: undefined });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ModelsPage', () => {
  it('lists each job with its cascade tier and states that turns run through harnesses', () => {
    renderPage();

    expect(screen.getByTestId('models-job-decision')).toBeInTheDocument();
    expect(screen.getByTestId('models-job-summary')).toBeInTheDocument();
    expect(screen.getByTestId('models-job-judge')).toBeInTheDocument();
    expect(screen.getByTestId('models-harness-note')).toHaveTextContent(
      'only through an allowed harness',
    );
    expect(screen.getByText('qwen-small')).toBeInTheDocument();
  });

  it('shows the assigned tier for jobs a local profile covers and a dash otherwise', () => {
    renderPage();

    expect(screen.getByTestId('models-job-decision').closest('tr')).toHaveTextContent('L2');
    expect(screen.getByTestId('models-job-summary').closest('tr')).not.toHaveTextContent(/L\d/);
    expect(assignedTierOf('decision', [localProfile as never])).toBe('L2');
    expect(assignedTierOf('summary', [localProfile as never])).toBeUndefined();
  });

  it('renders the allowed harness list read-only', () => {
    renderPage();

    const list = screen.getByTestId('harness-allowed');
    expect(list).toHaveTextContent('claude-code');
    expect(list).toHaveTextContent('codex');
    expect(list.querySelector('input,button')).toBeNull();
  });

  it('starts a bake-off for the chosen job', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('models-bakeoff-start'));

    expect(mutate).toHaveBeenCalledWith({ job: 'decision' });
  });

  it('shows the precision gate result and the recommendation', () => {
    renderPage([
      result({ profileId: 'passing', ownerPrecisionPer100: 97 }),
      result({ profileId: 'failing', ownerPrecisionPer100: 96 }),
    ]);

    expect(screen.getByText('Gate passed (97/100)')).toBeInTheDocument();
    expect(screen.getByText('Gate failed (96/100)')).toBeInTheDocument();
    expect(screen.getByTestId('models-bakeoff-recommendation')).toHaveTextContent(
      'Recommended: passing',
    );
  });

  it('treats a missing owner precision as not measured', () => {
    expect(precisionGate(result({}))).toEqual({ kind: 'not_measured' });
  });
});
