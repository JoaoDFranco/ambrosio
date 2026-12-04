// SPDX-License-Identifier: Apache-2.0
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chipFor, declaresStudyItemCreate, DigestsPage } from './digests-page';

const hooks = vi.hoisted(() => ({ useDigests: vi.fn() }));

vi.mock('../../api/hooks/learning', () => ({ useDigests: hooks.useDigests }));

const DIGEST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function mockDigests(): void {
  hooks.useDigests.mockImplementation((kind: string) => ({
    data: {
      pages: [
        {
          items: [
            {
              id: DIGEST_ID,
              kind,
              period: `${kind} 2026-01-02`,
              sections: [
                {
                  key: 'dreamCycleResults',
                  items: [
                    { ref: 'core/unit-one@r2', summary: 'A unit was revised.' },
                    { ref: 'acme/web#12', summary: 'A pull request merged.' },
                  ],
                },
              ],
              createdAt: '2026-01-02T00:00:00Z',
            },
          ],
          nextCursor: null,
        },
      ],
    },
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
  }));
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <DigestsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mockDigests();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DigestsPage', () => {
  it('shows every statement with reference chips that open the cited item', () => {
    renderPage();
    const chips = screen.getAllByTestId('reference-chip');
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveAttribute('href', '/brain/units/core%2Funit-one');
    expect(screen.getByText('A pull request merged.')).toBeInTheDocument();
    expect(screen.getByText('Dream cycle results')).toBeInTheDocument();
  });

  it('switches between the overnight, daily and weekly digests', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(hooks.useDigests).toHaveBeenLastCalledWith('overnight');
    await user.click(screen.getByTestId('digests-kind-weekly'));
    expect(hooks.useDigests).toHaveBeenLastCalledWith('weekly');
    expect(screen.getByText('weekly 2026-01-02')).toBeInTheDocument();
  });

  it('omits the research action while no study item create route is declared', () => {
    expect(declaresStudyItemCreate()).toBe(false);
    renderPage();
    expect(screen.queryByTestId('digest-research')).not.toBeInTheDocument();
  });

  it('maps reference strings to the matching chip kind', () => {
    expect(chipFor('core/unit-one@r3').kind).toBe('unit');
    expect(chipFor('run:abc').kind).toBe('run');
    expect(chipFor('acme/web#9').kind).toBe('pr');
    expect(chipFor('notes/page').kind).toBe('source');
  });
});
