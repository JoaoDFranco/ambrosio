// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the golden questions page. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GoldenQuestionsPage } from './golden-questions-page';

const hooks = vi.hoisted(() => ({
  useGoldenQuestions: vi.fn(),
  useConfirmGoldenQuestion: vi.fn(),
}));

vi.mock('../../api/hooks/eval-v2', () => hooks);

const SPAN = 'c'.repeat(64);
const confirmMutate = vi.fn();

function question(id: string, overrides: Record<string, unknown>) {
  return {
    id,
    stratum: 'current',
    scope: 'repo',
    asOf: '2026-01-01T00:00:00Z',
    split: 'held-out',
    origin: 'intake',
    question: `Question ${id}`,
    goldUnitKeys: ['team/unit-a'],
    goldEvidence: [{ locator: 'gh:acme/app@abcdef1:src/a.ts#L1-L4', spanSha256: SPAN }],
    status: 'drafted',
    updatedAt: '2026-01-02T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useGoldenQuestions.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    data: {
      items: [
        question('q1', {}),
        question('q2', { origin: 'probe', split: 'held-out', stratum: 'lure' }),
        question('q3', { status: 'confirmed' }),
      ],
      nextCursor: null,
    },
  });
  hooks.useConfirmGoldenQuestion.mockReturnValue({ isPending: false, mutate: confirmMutate });
});

describe('GoldenQuestionsPage', () => {
  it('groups questions by status', () => {
    render(<GoldenQuestionsPage />);
    expect(
      within(screen.getByTestId('golden-group-drafted')).getAllByRole('listitem').length,
    ).toBeGreaterThan(0);
    expect(screen.getByTestId('golden-group-confirmed')).toBeInTheDocument();
    expect(screen.queryByTestId('golden-group-retired')).toBeNull();
  });

  it('shows a probe question as tuning even when stored otherwise', () => {
    render(<GoldenQuestionsPage />);
    expect(screen.getByTestId('golden-split-q2')).toHaveTextContent('tuning');
    expect(screen.getByTestId('golden-split-q1')).toHaveTextContent('held-out');
    expect(screen.getByTestId('golden-stratum-q2')).toHaveTextContent('lure');
  });

  it('shows locators with a span hash prefix and no source text', () => {
    render(<GoldenQuestionsPage />);
    const row = screen.getByTestId('golden-q1');
    expect(within(row).getByText('team/unit-a')).toBeInTheDocument();
    expect(
      within(row).getByText(/gh:acme\/app@abcdef1:src\/a.ts#L1-L4 \(cccccccccccc\)/),
    ).toBeInTheDocument();
  });

  it('confirms a drafted question with its update token and announces the result', async () => {
    confirmMutate.mockImplementation((_input: unknown, options: { onSuccess: () => void }) => {
      options.onSuccess();
    });
    render(<GoldenQuestionsPage />);
    await userEvent.click(screen.getByTestId('golden-confirm-q1'));
    expect(confirmMutate).toHaveBeenCalledWith(
      { id: 'q1', request: { updatedAt: '2026-01-02T00:00:00Z' } },
      expect.anything(),
    );
    expect(screen.getByTestId('golden-status')).toHaveTextContent('Question confirmed.');
  });

  it('moves a question from the drafted group to the confirmed group once the list refreshes', async () => {
    const listing = (status: string) => ({
      isLoading: false,
      isError: false,
      isSuccess: true,
      data: { items: [question('q1', { status })], nextCursor: null },
    });
    hooks.useGoldenQuestions.mockReturnValue(listing('drafted'));
    confirmMutate.mockImplementation((_input: unknown, options: { onSuccess: () => void }) => {
      hooks.useGoldenQuestions.mockReturnValue(listing('confirmed'));
      options.onSuccess();
    });
    render(<GoldenQuestionsPage />);
    expect(
      within(screen.getByTestId('golden-group-drafted')).getByTestId('golden-confirm-q1'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('golden-confirm-q1'));
    expect(screen.queryByTestId('golden-group-drafted')).toBeNull();
    expect(screen.queryByTestId('golden-confirm-q1')).toBeNull();
    expect(
      within(screen.getByTestId('golden-group-confirmed')).getAllByRole('listitem').length,
    ).toBeGreaterThan(0);
  });

  it('offers no confirm action for an already confirmed question', () => {
    render(<GoldenQuestionsPage />);
    expect(screen.queryByTestId('golden-confirm-q3')).toBeNull();
  });
});
