// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the unit detail screen. */

import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnitPage } from './unit-page';

const hooks = vi.hoisted(() => ({
  useUnit: vi.fn(),
  useUnitHistory: vi.fn(),
  useUseLedger: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => hooks);

function baseUnit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'team/retries',
    rev: 4,
    status: 'accepted',
    classification: 'internal',
    statement: 'Retries use jittered backoff.',
    flavour: 'fact',
    body: {},
    evidence: [
      {
        source: 'wiki/page-a',
        locator: { originKey: 'origin-1', authorityClass: 'document' },
        stance: 'supports',
      },
      { source: 'wiki/page-a-copy', locator: { originKey: 'origin-1' }, stance: 'supports' },
      {
        source: 'code/retry.ts',
        locator: { originKey: 'origin-2', authorityClass: 'code' },
        stance: 'supports',
      },
    ],
    ...overrides,
  };
}

function renderUnit(
  unit: Record<string, unknown>,
  uses: readonly Record<string, unknown>[] = [],
  revisions: readonly Record<string, unknown>[] = [],
): void {
  hooks.useUnit.mockReturnValue({ data: { unit }, isLoading: false, isError: false });
  hooks.useUnitHistory.mockReturnValue({ data: { key: 'team/retries', revisions } });
  hooks.useUseLedger.mockReturnValue({ data: { items: uses, nextCursor: null } });
  render(
    <MemoryRouter initialEntries={['/ws/demo/brain/units/team%2Fretries']}>
      <Routes>
        <Route path="/ws/:slug/brain/units/:key" element={<UnitPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('UnitPage', () => {
  it('groups two copies of one origin under a single origin key', () => {
    renderUnit(baseUnit());
    const first = screen.getByTestId('unit-origin-origin-1');
    expect(within(first).getAllByRole('listitem')).toHaveLength(2);
    expect(within(first).getByText('2 copies, counts once')).toBeInTheDocument();
    expect(screen.getByTestId('unit-origin-origin-2')).toBeInTheDocument();
    expect(within(first).getByText('document')).toBeInTheDocument();
  });

  it('keeps the uses list separate from the evidence list', () => {
    renderUnit(baseUnit(), [
      {
        unitId: 'u',
        workItemId: 'w',
        runId: 'run-1',
        sha: 'a',
        passed: true,
        checkKind: 'ci',
        recordedAt: '2026-01-01T00:00:00Z',
      },
    ]);
    const evidence = screen.getByTestId('unit-evidence');
    const uses = screen.getByTestId('unit-uses');
    expect(within(uses).getByText('ci')).toBeInTheDocument();
    expect(within(evidence).queryByText('ci')).toBeNull();
    expect(within(uses).getByText(/not evidence/)).toBeInTheDocument();
  });

  it('offers an edit action on an unlocked unit', () => {
    renderUnit(baseUnit({ tier: 'T1', locked: false }));
    expect(screen.getByTestId('unit-edit')).toBeInTheDocument();
  });

  it('shows no edit action for a locked tier-one unit', () => {
    renderUnit(baseUnit({ tier: 'T1', locked: true }));
    expect(screen.queryByTestId('unit-edit')).toBeNull();
    expect(screen.getByTestId('unit-lock')).toHaveTextContent('locked');
    expect(screen.getByTestId('unit-locked-note')).toBeInTheDocument();
  });

  it('flags withdrawn upstream support and changed-since-check', () => {
    renderUnit(baseUnit({ upstreamSupportWithdrawn: true, changedSinceCheck: true }));
    expect(screen.getByText('upstream support withdrawn')).toBeInTheDocument();
    expect(screen.getByText('changed since check')).toBeInTheDocument();
  });

  it('renders no statement or evidence for a restricted unit', () => {
    renderUnit(baseUnit({ classification: 'restricted' }));
    expect(screen.queryByText('Retries use jittered backoff.')).toBeNull();
    expect(screen.getByTestId('unit-restricted')).toHaveTextContent('restricted');
    expect(screen.queryByTestId('unit-origin-origin-1')).toBeNull();
  });

  it('hides history summaries and uses for a unit restricted through its effective classification', () => {
    renderUnit(
      baseUnit({ effectiveClassification: 'restricted' }),
      [
        {
          runId: 'run-1',
          recordedAt: '2026-01-01T00:00:00Z',
          passed: true,
          checkKind: 'regression',
        },
      ],
      [{ ref: 'team/retries@3', at: '2026-01-02T00:00:00Z', summary: 'secret rationale' }],
    );
    expect(screen.getByTestId('unit-classification')).toHaveTextContent('restricted');
    expect(screen.getByTestId('unit-restricted')).toBeInTheDocument();
    expect(screen.queryByText('Retries use jittered backoff.')).toBeNull();
    expect(screen.queryByText(/secret rationale/)).toBeNull();
    expect(screen.queryByText('regression')).toBeNull();
    expect(screen.getByText('team/retries@3')).toBeInTheDocument();
  });
});
