// SPDX-License-Identifier: Apache-2.0
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CardsReview } from './cards-review';

const hooks = vi.hoisted(() => ({
  useDueLearningCards: vi.fn(),
  useReviewLearningCard: vi.fn(),
}));

vi.mock('../../api/hooks/learning', () => hooks);

const DUE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUSPENDED_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const reviewMutate = vi.fn();

function front(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    unitRef: 'core/unit-one@r2',
    scope: 'repo:acme/web',
    front: 'The queue never drops ____.',
    dueAt: '2026-01-02T00:00:00Z',
    ...overrides,
  };
}

function setup(items: readonly unknown[]): void {
  hooks.useDueLearningCards.mockReturnValue({ data: { items }, isLoading: false, isError: false });
  render(<CardsReview />);
}

beforeEach(() => {
  reviewMutate.mockResolvedValue({ id: DUE_ID, nextDueAt: '2026-01-05T00:00:00Z' });
  hooks.useReviewLearningCard.mockReturnValue({ mutateAsync: reviewMutate, isPending: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CardsReview', () => {
  it('shows the card bound to its unit revision', () => {
    setup([front(DUE_ID)]);
    expect(screen.getByTestId('card-unit-ref')).toHaveTextContent('core/unit-one@r2');
    expect(screen.getByTestId('card-front')).toHaveTextContent('The queue never drops');
  });

  it.each([
    ['1', 'again'],
    ['2', 'hard'],
    ['3', 'good'],
    ['4', 'easy'],
  ] as const)('rates the card with key %s as %s', async (key, rating) => {
    const user = userEvent.setup();
    setup([front(DUE_ID)]);
    await user.keyboard(key);
    await waitFor(() => expect(reviewMutate).toHaveBeenCalledWith({ id: DUE_ID, rating }));
  });

  it('rates the card with the rating buttons', async () => {
    const user = userEvent.setup();
    setup([front(DUE_ID)]);
    await user.click(screen.getByTestId('card-rate-good'));
    expect(reviewMutate).toHaveBeenCalledWith({ id: DUE_ID, rating: 'good' });
  });

  it('ignores other keys', async () => {
    const user = userEvent.setup();
    setup([front(DUE_ID)]);
    await user.keyboard('5a');
    expect(reviewMutate).not.toHaveBeenCalled();
  });

  it('lists a suspended card as successor drafted and never rates it', async () => {
    const user = userEvent.setup();
    setup([front(SUSPENDED_ID, { suspended: true })]);
    expect(screen.getByTestId(`card-suspended-${SUSPENDED_ID}`)).toHaveTextContent(
      'successor drafted',
    );
    expect(screen.getByTestId('cards-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('card-rate-good')).not.toBeInTheDocument();
    await user.keyboard('3');
    expect(reviewMutate).not.toHaveBeenCalled();
  });

  it('rates the first due card while a suspended card waits separately', async () => {
    const user = userEvent.setup();
    setup([front(SUSPENDED_ID, { suspended: true }), front(DUE_ID)]);
    await user.keyboard('4');
    await waitFor(() => expect(reviewMutate).toHaveBeenCalledWith({ id: DUE_ID, rating: 'easy' }));
    expect(screen.getByTestId('cards-suspended')).toBeInTheDocument();
  });

  it('shows the failure when a rating cannot be saved', async () => {
    const user = userEvent.setup();
    reviewMutate.mockRejectedValue(new Error('Card was superseded'));
    setup([front(DUE_ID)]);
    await user.click(screen.getByTestId('card-rate-hard'));
    expect(await screen.findByTestId('cards-error')).toHaveTextContent('Card was superseded');
  });
});
