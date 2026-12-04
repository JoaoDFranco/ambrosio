// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from './button.js';
import { EmptyState } from './empty-state.js';
import { Skeleton } from './skeleton.js';

export type SortDirection = 'asc' | 'desc';

export type DataTableColumn<T> = {
  id: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number | Date | null;
};

export type DataTableProps<T> = {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  getRowId: (row: T) => string;
  caption: string;
  initialSort?: { columnId: string; direction: SortDirection };
  onRowActivate?: (row: T) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  empty?: ReactNode;
  testId?: string;
};

type SortState = {
  columnId: string;
  direction: SortDirection;
};

function compareSortValues(
  left: string | number | Date | null,
  right: string | number | Date | null,
  direction: SortDirection,
): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }

  let result = 0;
  if (left instanceof Date && right instanceof Date) {
    result = left.getTime() - right.getTime();
  } else if (typeof left === 'number' && typeof right === 'number') {
    result = left - right;
  } else {
    result = String(left).localeCompare(String(right));
  }

  return direction === 'asc' ? result : -result;
}

function sortRows<T>(
  rows: readonly T[],
  columns: readonly DataTableColumn<T>[],
  sort: SortState | null,
): readonly T[] {
  if (sort === null) {
    return rows;
  }

  const column = columns.find((entry) => entry.id === sort.columnId);
  const sortValue = column?.sortValue;
  if (sortValue === undefined) {
    return rows;
  }

  const indexed = rows.map((row, index) => ({ row, index }));
  indexed.sort((left, right) => {
    const compared = compareSortValues(sortValue(left.row), sortValue(right.row), sort.direction);
    if (compared !== 0) {
      return compared;
    }
    return left.index - right.index;
  });

  return indexed.map((entry) => entry.row);
}

export function DataTable<T>({
  columns,
  rows,
  getRowId,
  caption,
  initialSort,
  onRowActivate,
  loading = false,
  error = null,
  onRetry,
  empty,
  testId,
}: DataTableProps<T>): React.JSX.Element {
  const [sort, setSort] = useState<SortState | null>(
    initialSort !== undefined ? initialSort : null,
  );
  const [focusedRowIndex, setFocusedRowIndex] = useState(0);
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());

  const sortedRows = useMemo(() => sortRows(rows, columns, sort), [rows, columns, sort]);

  const focusRow = useCallback((rowIndex: number): void => {
    rowRefs.current.get(rowIndex)?.focus();
  }, []);

  const handleSort = useCallback((columnId: string): void => {
    setSort((current) => {
      if (current?.columnId !== columnId) {
        return { columnId, direction: 'asc' };
      }
      return {
        columnId,
        direction: current.direction === 'asc' ? 'desc' : 'asc',
      };
    });
  }, []);

  const moveFocus = useCallback(
    (nextIndex: number): void => {
      if (sortedRows.length === 0) {
        return;
      }
      const clamped = Math.max(0, Math.min(sortedRows.length - 1, nextIndex));
      setFocusedRowIndex(clamped);
      focusRow(clamped);
    },
    [focusRow, sortedRows.length],
  );

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTableRowElement>, row: T, rowIndex: number): void => {
      const key = event.key;
      if (key === 'ArrowDown' || event.code === 'ArrowDown') {
        event.preventDefault();
        moveFocus(rowIndex + 1);
        return;
      }
      if (key === 'ArrowUp' || event.code === 'ArrowUp') {
        event.preventDefault();
        moveFocus(rowIndex - 1);
        return;
      }
      if (key === 'Home' || event.code === 'Home') {
        event.preventDefault();
        moveFocus(0);
        return;
      }
      if (key === 'End' || event.code === 'End') {
        event.preventDefault();
        moveFocus(sortedRows.length - 1);
        return;
      }
      if ((key === 'Enter' || key === ' ') && onRowActivate !== undefined) {
        event.preventDefault();
        onRowActivate(row);
      }
    },
    [moveFocus, onRowActivate, sortedRows.length],
  );

  if (error !== null && error.length > 0) {
    return (
      <div className="stack" data-gap="4" data-testid={testId}>
        <div role="alert">{error}</div>
        {onRetry !== undefined ? (
          <Button type="button" variant="secondary" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </div>
    );
  }

  if (loading) {
    return (
      <div aria-busy="true" data-testid={testId}>
        <table className="data-table">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.id} scope="col">
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: 3 }, (_, rowIndex) => (
              <tr key={rowIndex}>
                {columns.map((column) => (
                  <td key={column.id}>
                    <Skeleton lines={1} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div data-testid={testId}>
        {empty ?? (
          <EmptyState
            title="Nothing here yet"
            description="When items show up, they will appear in this table."
          />
        )}
      </div>
    );
  }

  return (
    <table className="data-table" data-testid={testId}>
      <caption>{caption}</caption>
      <thead>
        <tr>
          {columns.map((column) => {
            const isSortColumn = sort?.columnId === column.id;
            const ariaSort =
              column.sortValue !== undefined
                ? isSortColumn
                  ? sort?.direction === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
                : undefined;

            return (
              <th key={column.id} scope="col" aria-sort={ariaSort}>
                {column.sortValue !== undefined ? (
                  <button
                    type="button"
                    className="btn"
                    data-variant="ghost"
                    data-size="sm"
                    data-testid={testId !== undefined ? `${testId}-sort-${column.id}` : undefined}
                    onClick={() => {
                      handleSort(column.id);
                    }}
                  >
                    {column.header}
                  </button>
                ) : (
                  column.header
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sortedRows.map((row, rowIndex) => {
          const rowId = getRowId(row);
          return (
            <tr
              key={rowId}
              ref={(element) => {
                if (element === null) {
                  rowRefs.current.delete(rowIndex);
                  return;
                }
                rowRefs.current.set(rowIndex, element);
              }}
              tabIndex={rowIndex === focusedRowIndex ? 0 : -1}
              data-testid={testId !== undefined ? `${testId}-row-${rowId}` : undefined}
              onFocus={() => {
                setFocusedRowIndex(rowIndex);
              }}
              onKeyDown={(event) => {
                const activeRow = sortedRows[focusedRowIndex];
                if (activeRow === undefined) {
                  return;
                }
                handleRowKeyDown(event, activeRow, focusedRowIndex);
              }}
            >
              {columns.map((column) => (
                <td key={column.id}>{column.cell(row)}</td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
