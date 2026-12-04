// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the read-only maintenance panel. */

import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MaintenancePanel } from './maintenance-panel';

const hooks = vi.hoisted(() => ({ useMaintenanceReports: vi.fn() }));

vi.mock('../../api/hooks/knowledge', () => hooks);

function renderPanel(items: readonly Record<string, unknown>[]): void {
  hooks.useMaintenanceReports.mockReturnValue({
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
  });
  render(
    <MemoryRouter>
      <MaintenancePanel />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('MaintenancePanel', () => {
  it('groups reports under their maintenance headings with links to proposals', () => {
    renderPanel([
      { id: 'r1', kind: 'stale_units', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'r2', kind: 'duplicate_cluster', createdAt: '2026-01-02T00:00:00Z' },
      { id: 'r3', kind: 'index_health', createdAt: '2026-01-03T00:00:00Z' },
      { id: 'r4', kind: 'retirement_candidates', createdAt: '2026-01-04T00:00:00Z' },
      { id: 'r5', kind: 'misc', createdAt: '2026-01-05T00:00:00Z' },
    ]);
    expect(
      within(screen.getByTestId('maintenance-section-stale')).getByText('stale_units'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('maintenance-section-duplicates')).toBeInTheDocument();
    expect(screen.getByTestId('maintenance-section-index')).toBeInTheDocument();
    expect(screen.getByTestId('maintenance-section-retirement')).toBeInTheDocument();
    expect(screen.getByTestId('maintenance-section-other')).toBeInTheDocument();
    const link = within(screen.getByTestId('maintenance-report-r1')).getByRole('link');
    expect(link).toHaveAttribute('href', expect.stringContaining('brain/proposals'));
  });

  it('shows an empty state without reports and offers no mutation controls', () => {
    renderPanel([]);
    expect(screen.getByText('Nothing needs attention')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
