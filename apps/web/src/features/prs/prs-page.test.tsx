// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the PR inbox. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { snapshot } from './fixtures';
import { PrsPage } from './prs-page';

const hooks = vi.hoisted(() => ({
  usePrs: vi.fn(),
  usePrGraph: vi.fn(),
  useCreateExternalReview: vi.fn(),
}));

vi.mock('../../api/hooks/reviews', () => hooks);

function pages<T>(items: readonly T[]): unknown {
  return {
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };
}

function Location(): React.JSX.Element {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

const mine = snapshot(41, { reviewDecision: 'APPROVED' });
const agent = snapshot(42, {
  authoredByAgent: true,
  workItemExternalKey: 'TEAM-7',
  title: 'Agent change',
});
const colleague = snapshot(43, { title: 'Colleague change' });
const stacked = snapshot(
  44,
  { reviewDecision: 'APPROVED' },
  { dependencies: [{ kind: 'stacked_on', to: 'acme/app#41', source: 'human', status: 'open' }] },
);

const mutate = vi.fn();

beforeEach(() => {
  mutate.mockReset();
  hooks.usePrs.mockReturnValue(pages([mine, agent, colleague, stacked]));
  hooks.usePrGraph.mockReturnValue({ data: { nodes: [mine, stacked], edges: [] } });
  hooks.useCreateExternalReview.mockReturnValue({ mutate, isPending: false });
});

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/prs']}>
      <PrsPage />
      <Location />
    </MemoryRouter>,
  );
}

describe('PrsPage', () => {
  it('shows the four inbox tabs', () => {
    renderPage();
    for (const key of ['mine', 'agent', 'colleagues', 'stack']) {
      expect(screen.getByTestId(`prs-tab-${key}`)).toBeInTheDocument();
    }
  });

  it('lists the external key, title, age, CI state, blocking state and agent badge on a row', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('prs-tab-agent'));
    const row = screen.getByTestId('pr-row-acme-app--42');
    expect(row).toHaveTextContent('acme/app#42');
    expect(row).toHaveTextContent('TEAM-7');
    expect(row).toHaveTextContent('Agent change');
    expect(row).toHaveTextContent('opened');
    expect(row).toHaveTextContent('CI passing');
    expect(row).toHaveTextContent('not blocked');
    expect(within(row).getByText('agent PR')).toBeInTheDocument();
  });

  it('moves the selection with j and k and opens the cockpit with Enter', async () => {
    const user = userEvent.setup();
    hooks.usePrs.mockReturnValue(
      pages([
        snapshot(51, { reviewDecision: 'APPROVED' }),
        snapshot(52, { reviewDecision: 'APPROVED' }),
      ]),
    );
    renderPage();
    await user.keyboard('j');
    expect(screen.getByTestId('pr-row-acme-app--51')).toHaveAttribute('data-selected', 'true');
    await user.keyboard('j');
    expect(screen.getByTestId('pr-row-acme-app--52')).toHaveAttribute('data-selected', 'true');
    await user.keyboard('k');
    expect(screen.getByTestId('pr-row-acme-app--51')).toHaveAttribute('data-selected', 'true');
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('location')).toHaveTextContent('/prs/51/review');
  });

  it('ignores j and k while focus is inside a text input', async () => {
    const user = userEvent.setup();
    renderPage();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    await user.keyboard('j');
    expect(screen.getByTestId('pr-row-acme-app--41')).toHaveAttribute('data-selected', 'false');
    input.remove();
  });

  it('keeps the colleagues tab empty until the API reports requested reviewers', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('prs-tab-colleagues'));
    expect(screen.getByText(/requested reviewer/i)).toBeInTheDocument();
    expect(screen.queryByTestId('pr-colleague-review-acme-app--43')).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('lists PRs that take part in the dependency graph on the stack tab', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('prs-tab-stack'));
    expect(screen.getByTestId('pr-row-acme-app--44')).toBeInTheDocument();
    expect(screen.getByTestId('pr-row-acme-app--41')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-row-acme-app--43')).toBeNull();
  });

  it('offers no approve, request changes or merge control', async () => {
    const user = userEvent.setup();
    renderPage();
    for (const key of ['mine', 'agent', 'colleagues', 'stack']) {
      await user.click(screen.getByTestId(`prs-tab-${key}`));
      expect(screen.queryByRole('button', { name: /approve|request changes|merge/i })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: /approve|request changes|merge/i })).toBeNull();
    }
  });
});
