// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the SQL screen: gating, approval-bound execution and restricted columns. */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SqlPage, readAllowlistCheck } from './sql-page';

const useToggles = vi.hoisted(() => vi.fn());
const useAskSqlQuestion = vi.hoisted(() => vi.fn());
const useExecuteSqlQuery = vi.hoisted(() => vi.fn());
const useCreateApproval = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useToggles,
  useAskSqlQuestion,
  useExecuteSqlQuery,
  useCreateApproval,
}));

const QUERY_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_ID = '33333333-3333-4333-8333-333333333333';
const validation = JSON.stringify({
  statementType: 'select',
  tables: ['app.runs'],
  limit: 100,
  target: 'ambrosio',
  sqlHash: `sha256:${'b'.repeat(64)}`,
});

const query = {
  id: QUERY_ID,
  question: 'How many runs?',
  sql: 'select count(*) from app.runs limit 100',
  dialect: 'postgres',
  target: 'ambrosio',
  validation,
  executed: false,
  verifiedUnitId: null,
};

const executeMutate = vi.fn();
const approvalMutate = vi.fn();

function togglesWith(mode: string): void {
  useToggles.mockReturnValue({
    data: { items: [{ key: 'sql.execute', mode, locked: false, setByLayer: 'personal' }] },
  });
}

beforeEach(() => {
  togglesWith('on');
  useAskSqlQuestion.mockReturnValue({
    isPending: false,
    mutate: (_request: unknown, options: { onSuccess: (value: unknown) => void }) => {
      options.onSuccess(query);
    },
  });
  executeMutate.mockResolvedValue({
    columns: ['name', 'restricted_note'],
    rows: [['alpha', 'secret text']],
    rowCount: 1,
    truncated: false,
  });
  useExecuteSqlQuery.mockReturnValue({ mutateAsync: executeMutate });
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  vi.clearAllMocks();
});

async function askQuestion(): Promise<void> {
  const user = userEvent.setup();
  render(<SqlPage />);
  await user.type(screen.getByTestId('sql-question'), 'How many runs?');
  await user.click(screen.getByTestId('sql-ask'));
}

describe('SqlPage', () => {
  it('shows the generated SQL as read-only code with the allowlist check', async () => {
    await askQuestion();

    expect(screen.getByTestId('sql-code')).toHaveTextContent(
      'select count(*) from app.runs limit 100',
    );
    expect(screen.getByTestId('sql-check')).toHaveTextContent('Allowlist check passed');
    expect(screen.getByTestId('sql-check')).toHaveTextContent('row limit 100');
  });

  it('keeps Execute disabled while the execution toggle is off', async () => {
    togglesWith('off');
    await askQuestion();

    expect(screen.getByTestId('sql-execute')).toBeDisabled();
    expect(screen.getByTestId('sql-execute-off')).toBeInTheDocument();
  });

  it('keeps Execute disabled when the allowlist check failed', async () => {
    useAskSqlQuestion.mockReturnValue({
      isPending: false,
      mutate: (_request: unknown, options: { onSuccess: (value: unknown) => void }) => {
        options.onSuccess({ ...query, validation: 'table_not_allowlisted' });
      },
    });
    await askQuestion();

    expect(screen.getByTestId('sql-execute')).toBeDisabled();
    expect(screen.getByTestId('sql-check')).toHaveTextContent('Allowlist check failed');
  });

  it('creates a sql.execute approval, sends its id and hides restricted columns', async () => {
    const user = userEvent.setup();
    await askQuestion();

    await user.click(screen.getByTestId('sql-execute'));
    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent('sql.execute');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(executeMutate).toHaveBeenCalledWith({ id: QUERY_ID, approvalId: APPROVAL_ID });
    });
    expect(approvalMutate.mock.calls[0]?.[0]).toMatchObject({ action: 'sql.execute' });
    await waitFor(() => {
      expect(screen.getByTestId('sql-results')).toBeInTheDocument();
    });
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('restricted_note')).toBeNull();
    expect(screen.queryByText('secret text')).toBeNull();
  });
});

describe('readAllowlistCheck', () => {
  it('fails closed on anything other than a complete select validation', () => {
    expect(readAllowlistCheck('not json').kind).toBe('failed');
    expect(readAllowlistCheck('{"statementType":"select"}').kind).toBe('failed');
    expect(readAllowlistCheck(validation).kind).toBe('passed');
  });
});
