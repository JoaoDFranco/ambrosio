// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the judge labelling page. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { JudgeLabellingPage } from './judge-labelling-page';

const hooks = vi.hoisted(() => ({
  useJudgeQueue: vi.fn(),
  useJudgeMeasurements: vi.fn(),
  useRecordJudgeLabel: vi.fn(),
}));

vi.mock('../../api/hooks/eval-v2', () => hooks);

const recordMutate = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useJudgeQueue.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    data: {
      items: [
        {
          id: 'item-1',
          questionId: 'q-1',
          question: 'Does the evidence support the claim?',
          options: [{ key: 'A', text: 'The claim text' }],
          prediction: 'secret-verdict',
        },
      ],
      nextCursor: null,
    },
  });
  hooks.useJudgeMeasurements.mockReturnValue({
    isError: false,
    data: { items: [{ flavour: 'support', labelled: 42, agreement: 0.9 }] },
  });
  hooks.useRecordJudgeLabel.mockReturnValue({ isPending: false, mutate: recordMutate });
  recordMutate.mockImplementation((_input: unknown, options: { onSuccess: () => void }) => {
    options.onSuccess();
  });
});

describe('JudgeLabellingPage', () => {
  it('renders no model prediction for the item', () => {
    const { container } = render(<JudgeLabellingPage />);
    expect(container.textContent).not.toContain('secret-verdict');
    expect(container.textContent?.toLowerCase()).not.toContain('prediction');
  });

  it.each([
    ['1', 'entailed'],
    ['2', 'partial'],
    ['3', 'conflict'],
    ['4', 'baseless'],
  ] as const)('key %s records the %s label', async (key, label) => {
    render(<JudgeLabellingPage />);
    await userEvent.keyboard(key);
    expect(recordMutate).toHaveBeenCalledWith({ itemId: 'item-1', label }, expect.anything());
    expect(screen.getByTestId('judge-status')).toHaveTextContent(`Recorded ${label}.`);
  });

  it('records the label of a clicked button', async () => {
    render(<JudgeLabellingPage />);
    await userEvent.click(screen.getByTestId('judge-label-conflict'));
    expect(recordMutate).toHaveBeenCalledWith(
      { itemId: 'item-1', label: 'conflict' },
      expect.anything(),
    );
  });

  it('ignores label keys typed in a text field', async () => {
    render(
      <>
        <input aria-label="note" />
        <JudgeLabellingPage />
      </>,
    );
    await userEvent.type(screen.getByLabelText('note'), '1');
    expect(recordMutate).not.toHaveBeenCalled();
  });

  it('shows labelled counts and agreement per flavour', () => {
    render(<JudgeLabellingPage />);
    expect(screen.getByTestId('judge-flavour-support')).toHaveTextContent('42 labelled');
    expect(screen.getByTestId('judge-flavour-support')).toHaveTextContent('90%');
  });
});
