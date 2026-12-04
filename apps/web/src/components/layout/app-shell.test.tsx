// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';

import { COPY } from '../../lib/copy.js';
import { DEFAULT_DENSITY, DEFAULT_THEME } from '../../lib/theme.js';
import { AppShell } from './app-shell.js';
import { SIDEBAR_STORAGE_KEY } from './nav-items.js';
import { Pane } from './pane.js';
import { StatusBar } from './status-bar.js';

vi.mock('../../api/hooks/workspaces.js', () => ({
  useWorkspaces: () => ({ data: { items: [] }, isLoading: false, isError: false, error: null }),
}));

vi.mock('../../api/hooks/projects.js', () => ({
  useProjects: () => ({
    data: { items: [], nextCursor: null },
    isLoading: false,
    isError: false,
    error: null,
  }),
  useHandoffPacket: () => ({ data: undefined, isLoading: false, isError: false, error: null }),
  useParkProject: () => ({ mutate: vi.fn(), isPending: false }),
}));

const themeStorage = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
};

function mockMatchMedia(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: matches && query === '(max-width: 768px)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function renderShell(path = '/', overrides: Partial<Parameters<typeof AppShell>[0]> = {}): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <AppShell
              pane={{ title: 'Today', status: 'ready', children: <p>Body</p> }}
              awaitingReviewCount={0}
              runningCount={0}
              connectionState="connected"
              theme={DEFAULT_THEME}
              density={DEFAULT_DENSITY}
              themeStorage={themeStorage}
              onThemeChange={vi.fn()}
              onDensityChange={vi.fn()}
              {...overrides}
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('AppShell', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
    Element.prototype.scrollIntoView = (): void => {};
  });

  beforeEach(() => {
    mockMatchMedia(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders rail, sidebar, main pane and status bar, and the skip link moves focus to main', async () => {
    const user = userEvent.setup();
    renderShell();

    expect(screen.getByTestId('app-shell')).toHaveClass('app-shell');
    expect(screen.getByTestId('icon-rail')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('main-pane')).toBeInTheDocument();
    expect(screen.getByTestId('status-bar')).toBeInTheDocument();

    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    await user.click(skip);

    const main = document.getElementById('main-content');
    expect(main).toHaveFocus();
  });

  it('marks the active route with aria-current=page and cycles sidebar modes with persistence', async () => {
    const user = userEvent.setup();
    localStorage.removeItem(SIDEBAR_STORAGE_KEY);
    renderShell('/queue');

    const queueLink = screen.getAllByRole('link', { name: 'Queue' })[0];
    expect(queueLink).toHaveAttribute('aria-current', 'page');

    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' });
    const shell = screen.getByTestId('app-shell');

    expect(shell).toHaveAttribute('data-sidebar', 'wide');
    await user.click(toggle);
    expect(shell).toHaveAttribute('data-sidebar', 'mini');
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('mini');

    await user.click(toggle);
    expect(shell).toHaveAttribute('data-sidebar', 'off');

    await user.click(toggle);
    expect(shell).toHaveAttribute('data-sidebar', 'wide');
  });

  it('shows review-capacity at-limit only when awaiting PRs exceed the limit', () => {
    render(
      <StatusBar
        awaitingReviewCount={3}
        reviewCapacityLimit={3}
        runningCount={0}
        connectionState="connected"
      />,
    );
    expect(screen.getByTestId('review-capacity')).toHaveAttribute('data-state', 'ok');

    render(
      <StatusBar
        awaitingReviewCount={4}
        reviewCapacityLimit={3}
        runningCount={0}
        connectionState="connected"
      />,
    );
    expect(screen.getAllByTestId('review-capacity')[1]).toHaveAttribute('data-state', 'at-limit');
  });

  it('renders Pane loading, empty and error-with-retry states', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(<Pane title="Queue" status="loading" />);
    expect(screen.getByTestId('pane-loading')).toHaveAttribute('aria-busy', 'true');

    rerender(
      <Pane
        title="Queue"
        status="empty"
        empty={{ title: 'Empty harbour', description: COPY.empty.queue }}
      />,
    );
    expect(screen.getByTestId('pane-empty')).toHaveTextContent(COPY.empty.queue);

    rerender(
      <Pane
        title="Queue"
        status="error"
        error={{ message: COPY.error.default }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(COPY.error.default);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders Pane empty and error states with COPY fallbacks when props are omitted', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(<Pane title="Queue" status="empty" />);
    expect(screen.getByTestId('pane-empty')).toHaveTextContent(COPY.error.notFound);
    expect(screen.getByTestId('pane-empty')).toHaveTextContent(COPY.empty.queue);

    rerender(<Pane title="Queue" status="error" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent(COPY.error.default);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('opens and closes the mobile sidebar drawer from the rail toggle', async () => {
    const user = userEvent.setup();
    mockMatchMedia(true);

    renderShell();
    const shell = screen.getByTestId('app-shell');
    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' });

    expect(shell).toHaveAttribute('data-drawer-open', 'false');
    await user.click(toggle);
    expect(shell).toHaveAttribute('data-drawer-open', 'true');
    expect(shell).toHaveAttribute('data-sidebar', 'wide');

    await user.click(toggle);
    expect(shell).toHaveAttribute('data-drawer-open', 'false');
  });

  it('closes the mobile drawer on Escape', async () => {
    const user = userEvent.setup();
    mockMatchMedia(true);

    renderShell();
    const shell = screen.getByTestId('app-shell');
    await user.click(screen.getByRole('button', { name: 'Toggle sidebar' }));
    expect(shell).toHaveAttribute('data-drawer-open', 'true');

    await user.keyboard('{Escape}');
    expect(shell).toHaveAttribute('data-drawer-open', 'false');
  });
});
