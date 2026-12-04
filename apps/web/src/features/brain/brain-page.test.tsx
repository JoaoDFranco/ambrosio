// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for brain search results. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrainPage } from './brain-page';

const hooks = vi.hoisted(() => ({
  useUnits: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => ({ useUnits: hooks.useUnits }));
vi.mock('./dream-runner-bar', () => ({
  DreamRunnerBar: () => <div data-testid="dream-runner-bar" />,
}));
vi.mock('./maintenance-panel', () => ({
  MaintenancePanel: () => <div data-testid="brain-maintenance" />,
}));

function unit(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key,
    rev: 2,
    status: 'accepted',
    classification: 'internal',
    statement: `statement of ${key}`,
    flavour: 'fact',
    evidence: [],
    body: {},
    ...overrides,
  };
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <BrainPage />
    </MemoryRouter>,
  );
}

function resolveWith(units: readonly Record<string, unknown>[]): void {
  hooks.useUnits.mockReturnValue({
    data: { pages: [{ items: units, nextCursor: null }] },
    isLoading: false,
    isError: false,
  });
}

beforeEach(() => {
  resolveWith([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('BrainPage', () => {
  it('renders tier, classification and mounted-brain provenance badges on a result', () => {
    resolveWith([unit('team/retries', { tier: 'T2', mountScope: 'team:platform' })]);
    renderPage();
    const row = screen.getByTestId('brain-result-team/retries');
    expect(within(row).getByText('T2')).toBeInTheDocument();
    expect(within(row).getByText('internal')).toBeInTheDocument();
    expect(within(row).getByText('[BRAIN: team:platform]')).toBeInTheDocument();
    expect(within(row).getByText('statement of team/retries')).toBeInTheDocument();
  });

  it('shows only the restricted label for a restricted result and never its statement', () => {
    resolveWith([unit('team/secret', { classification: 'restricted', statement: 'launch codes' })]);
    renderPage();
    const row = screen.getByTestId('brain-result-team/secret');
    expect(within(row).getAllByText('restricted').length).toBeGreaterThan(0);
    expect(screen.queryByText('launch codes')).toBeNull();
  });

  it('treats a result whose effective classification is restricted as restricted', () => {
    resolveWith([
      unit('team/derived', { effectiveClassification: 'restricted', statement: 'derived secret' }),
    ]);
    renderPage();
    const row = screen.getByTestId('brain-result-team/derived');
    expect(within(row).getAllByText('restricted').length).toBeGreaterThan(0);
    expect(within(row).queryByText('internal')).toBeNull();
    expect(screen.queryByText('derived secret')).toBeNull();
  });

  it('treats an unknown classification as restricted', () => {
    resolveWith([unit('team/odd', { classification: 'mystery', statement: 'odd text' })]);
    renderPage();
    expect(screen.queryByText('odd text')).toBeNull();
  });

  it('passes the search text to the units query', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(screen.getByTestId('brain-search'), 'retry');
    const lastCall = hooks.useUnits.mock.calls.at(-1)?.[0] as { q?: string } | undefined;
    expect(lastCall?.q).toBe('retry');
  });

  it('filters results by tier on the client', async () => {
    const user = userEvent.setup();
    resolveWith([unit('team/a', { tier: 'T1' }), unit('team/b', { tier: 'T3' })]);
    renderPage();
    await user.selectOptions(screen.getByTestId('brain-facet-tier'), 'T3');
    expect(screen.queryByTestId('brain-result-team/a')).toBeNull();
    expect(screen.getByTestId('brain-result-team/b')).toBeInTheDocument();
  });

  it('hosts the Dream runner bar and shows an empty state without results', () => {
    renderPage();
    expect(screen.getByTestId('dream-runner-bar')).toBeInTheDocument();
    expect(screen.getByText('No results')).toBeInTheDocument();
  });
});
