// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the acceptance-criteria matrix. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { AcMatrix, type AcRow } from './ac-matrix';

const rows: readonly AcRow[] = [
  {
    id: 'ac-1',
    criterion: 'Retries are capped',
    status: 'mapped',
    evidence: [{ path: 'src/a.ts', line: 4 }],
  },
  { id: 'ac-2', criterion: 'Errors are logged', status: 'partial', evidence: [] },
  { id: 'ac-3', criterion: 'Docs are updated', status: 'unmapped', evidence: [] },
];

describe('AcMatrix', () => {
  it('renders one row per criterion with its mapping status', () => {
    render(<AcMatrix rows={rows} />);
    expect(within(screen.getByTestId('ac-row-ac-1')).getByText('Mapped')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('ac-row-ac-2')).getByText('Partly mapped'),
    ).toBeInTheDocument();
    expect(within(screen.getByTestId('ac-row-ac-3')).getByText('Not mapped')).toBeInTheDocument();
  });

  it('opens the evidence line when its link is used', async () => {
    const user = userEvent.setup();
    const onOpenEvidence = vi.fn();
    render(<AcMatrix rows={rows} onOpenEvidence={onOpenEvidence} />);
    await user.click(screen.getByRole('button', { name: 'src/a.ts:4' }));
    expect(onOpenEvidence).toHaveBeenCalledWith({ path: 'src/a.ts', line: 4 });
  });

  it('explains when no criteria were reported', () => {
    render(<AcMatrix rows={[]} />);
    expect(screen.getByText(/No acceptance criteria were reported/)).toBeInTheDocument();
  });
});
