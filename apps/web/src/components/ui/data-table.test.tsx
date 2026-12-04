// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { DataTable, type DataTableColumn } from './data-table.js';

type Row = {
  id: string;
  name: string;
  score: number | null;
};

const columns: DataTableColumn<Row>[] = [
  {
    id: 'name',
    header: 'Name',
    cell: (row) => row.name,
    sortValue: (row) => row.name,
  },
  {
    id: 'score',
    header: 'Score',
    cell: (row) => (row.score === null ? '—' : String(row.score)),
    sortValue: (row) => row.score,
  },
];

const sampleRows: Row[] = [
  { id: 'a', name: 'Bravo', score: 2 },
  { id: 'b', name: 'Alpha', score: null },
  { id: 'c', name: 'Charlie', score: 1 },
];

describe('DataTable', () => {
  it('sorts ascending then descending and updates aria-sort', async () => {
    const user = userEvent.setup();

    render(
      <DataTable
        testId="runs"
        caption="Runs"
        columns={columns}
        rows={sampleRows}
        getRowId={(row) => row.id}
      />,
    );

    const nameSort = screen.getByTestId('runs-sort-name');
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'none');

    await user.click(nameSort);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    expect(screen.getByTestId('runs-row-b')).toHaveTextContent('Alpha');

    await user.click(nameSort);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('moves row focus with ArrowDown and End and activates on Enter', async () => {
    const onRowActivate = vi.fn();

    render(
      <DataTable
        testId="runs"
        caption="Runs"
        columns={columns}
        rows={sampleRows}
        getRowId={(row) => row.id}
        onRowActivate={onRowActivate}
      />,
    );

    const firstRow = screen.getByTestId('runs-row-a');
    firstRow.focus();
    expect(firstRow).toHaveAttribute('tabindex', '0');

    fireEvent(firstRow, createEvent.keyDown(firstRow, { key: 'ArrowDown', code: 'ArrowDown' }));
    await waitFor(() => {
      expect(screen.getByTestId('runs-row-b')).toHaveAttribute('tabindex', '0');
    });

    const rowB = screen.getByTestId('runs-row-b');
    rowB.focus();
    fireEvent(rowB, createEvent.keyDown(rowB, { key: 'End', code: 'End' }));
    await waitFor(() => {
      expect(screen.getByTestId('runs-row-c')).toHaveAttribute('tabindex', '0');
    });

    const rowC = screen.getByTestId('runs-row-c');
    rowC.focus();
    fireEvent(rowC, createEvent.keyDown(rowC, { key: 'Enter', code: 'Enter' }));
    expect(onRowActivate).toHaveBeenCalledWith(sampleRows[2]);
  });

  it('renders skeleton when loading, alert with Retry when error, and empty state when rows are empty', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <DataTable
        testId="runs"
        caption="Runs"
        columns={columns}
        rows={sampleRows}
        getRowId={(row) => row.id}
        loading
      />,
    );

    expect(screen.getByTestId('runs')).toHaveAttribute('aria-busy', 'true');

    rerender(
      <DataTable
        testId="runs"
        caption="Runs"
        columns={columns}
        rows={sampleRows}
        getRowId={(row) => row.id}
        error="Could not load runs"
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load runs');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DataTable
        testId="runs"
        caption="Runs"
        columns={columns}
        rows={[]}
        getRowId={(row) => row.id}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Nothing here yet' })).toBeInTheDocument();
  });

  it('forwards data-testid to rows and sort headers', () => {
    render(
      <DataTable
        testId="items"
        caption="Items"
        columns={columns}
        rows={sampleRows}
        getRowId={(row) => row.id}
      />,
    );

    expect(screen.getByTestId('items-sort-name')).toBeInTheDocument();
    expect(screen.getByTestId('items-row-a')).toBeInTheDocument();
  });
});
