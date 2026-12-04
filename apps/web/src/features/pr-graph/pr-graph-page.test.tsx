// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the PR graph screen. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { snapshot } from '../prs/fixtures';
import { PrGraphPage } from './pr-graph-page';

const hooks = vi.hoisted(() => ({
  usePrGraph: vi.fn(),
  useCreatePrDependency: vi.fn(),
}));

vi.mock('../../api/hooks/reviews', () => hooks);

const base = snapshot(41, { reviewDecision: 'APPROVED' });
const top = snapshot(
  42,
  {},
  {
    dependencies: [{ kind: 'stacked_on', to: 'acme/app#41', source: 'human', status: 'open' }],
    blockedBy: ['waiting on acme/app#41'],
  },
);
const mutate = vi.fn();

beforeEach(() => {
  mutate.mockReset();
  hooks.usePrGraph.mockReturnValue({
    data: { nodes: [base, top], edges: [] },
    isLoading: false,
    isError: false,
  });
  hooks.useCreatePrDependency.mockReturnValue({ mutate, isPending: false });
});

function renderPage(): void {
  render(
    <MemoryRouter>
      <PrGraphPage />
    </MemoryRouter>,
  );
}

describe('PrGraphPage', () => {
  it('lists every node and dependency edge in the table alternative', () => {
    renderPage();
    expect(screen.getByTestId('pr-node-acme/app#41')).toBeInTheDocument();
    expect(screen.getByTestId('pr-node-acme/app#42')).toBeInTheDocument();
    expect(screen.getByTestId('pr-edge-acme/app#42-acme/app#41')).toHaveTextContent('stacked_on');
  });

  it('summarises blockers per node', () => {
    renderPage();
    expect(screen.getByTestId('pr-blockers-acme/app#42')).toHaveTextContent(
      'waiting on acme/app#41',
    );
  });

  it('offers no blocker comment action because the review routes declare none', () => {
    renderPage();
    expect(screen.queryByRole('button', { name: /blocker comment/i })).toBeNull();
  });

  it('shows the cycle message and keeps the form values after a 409 conflict', async () => {
    const user = userEvent.setup();
    mutate.mockImplementation(
      (_variables: unknown, options: { onError: (error: unknown) => void }) => {
        options.onError({ status: 409, code: 'conflict', title: 'Conflict' });
      },
    );
    renderPage();
    await user.selectOptions(screen.getByLabelText('From'), 'acme/app#41');
    await user.selectOptions(screen.getByLabelText('To'), 'acme/app#42');
    await user.click(screen.getByRole('button', { name: 'Add link' }));
    expect(mutate.mock.calls[0]?.[0]).toEqual({
      fromPr: 'acme/app#41',
      toPr: 'acme/app#42',
      kind: 'stacked_on',
    });
    expect(screen.getByTestId('pr-graph-link-error')).toHaveTextContent(
      'this link would create a cycle',
    );
    expect(screen.getByLabelText('From')).toHaveValue('acme/app#41');
    expect(screen.getByLabelText('To')).toHaveValue('acme/app#42');
  });

  it('clears the form after a link is created', async () => {
    const user = userEvent.setup();
    mutate.mockImplementation((_variables: unknown, options: { onSuccess: () => void }) => {
      options.onSuccess();
    });
    renderPage();
    await user.selectOptions(screen.getByLabelText('From'), 'acme/app#41');
    await user.selectOptions(screen.getByLabelText('To'), 'acme/app#42');
    await user.click(screen.getByRole('button', { name: 'Add link' }));
    expect(screen.getByLabelText('From')).toHaveValue('');
    expect(screen.queryByTestId('pr-graph-link-error')).toBeNull();
  });
});
