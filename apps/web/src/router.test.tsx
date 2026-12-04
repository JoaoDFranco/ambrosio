// SPDX-License-Identifier: Apache-2.0
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ShortcutsProvider, ThemeProvider } from './App';
import { ToastProvider } from './components/ui/toast';
import { TooltipProvider } from './components/ui/tooltip';
import { APP_ROUTES, createAppRouter, legacyTarget, type Router } from './router';
import { installApiStub } from './test/api-stub';

const healthState = vi.hoisted(() => ({ fail: false }));

vi.mock('./features/health/health-page', () => ({
  HealthPage: (): React.JSX.Element => {
    if (healthState.fail) {
      throw Object.assign(new Error('boom'), {
        status: 500,
        code: 'unavailable',
        title: 'Health exploded',
      });
    }
    return <div data-testid="health-page">Healthy</div>;
  },
}));

vi.mock('./features/prs/review-cockpit', () => ({
  ReviewCockpit: (): React.JSX.Element => <div data-testid="review-cockpit">Cockpit</div>,
}));

const V1_PATHS = [
  '/',
  '/tickets',
  '/import',
  '/queue',
  '/intake/:id',
  '/plans/:id',
  '/runs/:id',
  '/prs',
  '/prs/:id/review',
  '/pr-graph',
  '/colleague-reviews/:id',
  '/brain',
  '/brain/units/:key',
  '/brain/proposals',
  '/ingest',
  '/book',
  '/explainers/:id',
  '/blueprints',
  '/agents',
  '/agents/:key/bag',
  '/learning',
  '/digests',
  '/dream',
  '/models',
  '/sql',
  '/outbox',
  '/ecosystem',
  '/exports',
  '/settings',
  '/profiles',
  '/health',
];

function concrete(template: string): string {
  return template.replace(/:([A-Za-z]+)/g, (_match, name: string) => `${name}-1`);
}

function renderRouter(router: Router): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <TooltipProvider>
          <ToastProvider>
            <ShortcutsProvider>
              <RouterProvider router={router} />
            </ShortcutsProvider>
          </ToastProvider>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function installDomStubs(): void {
  class ResizeObserverMock {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverMock);
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
}

beforeEach(() => {
  installDomStubs();
  healthState.fail = false;
  installApiStub({
    workspaces: [
      { slug: 'alpha', displayName: 'Alpha', isDefault: false },
      { slug: 'default', displayName: 'Default', isDefault: true },
    ],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('route table', () => {
  it('registers exactly the thirty-one legacy paths', () => {
    const legacy = APP_ROUTES.flatMap((entry) =>
      entry.legacyPath === null ? [] : [entry.legacyPath],
    );
    expect([...legacy].sort()).toEqual([...V1_PATHS].sort());
    expect(new Set(legacy).size).toBe(31);
  });

  it('gives every route a title and a test id', () => {
    for (const entry of APP_ROUTES) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.testId.length).toBeGreaterThan(0);
    }
  });

  it('maps legacy params onto the renamed workspace params', () => {
    const review = APP_ROUTES.find((entry) => entry.legacyPath === '/prs/:id/review');
    expect(review).toBeDefined();
    if (review !== undefined) {
      expect(legacyTarget('alpha', review, { id: '42' })).toBe('/ws/alpha/prs/42/review');
    }
  });
});

describe('legacy redirects', () => {
  it.each(V1_PATHS)('redirects %s into the active workspace', async (legacy) => {
    const path = concrete(legacy);
    const router = createAppRouter({
      initialSlug: 'alpha',
      initialEntries: [`${path}?q=1`],
    });
    renderRouter(router);
    await waitFor(() => {
      expect(router.state.location.pathname.startsWith('/ws/alpha')).toBe(true);
    });
    expect(router.state.location.search).toBe('?q=1');
  });

  it('carries params and renamed screens across', async () => {
    const expectations: ReadonlyArray<readonly [string, string]> = [
      ['/prs/7/review', '/ws/alpha/prs/7/review'],
      ['/book', '/ws/alpha/library'],
      ['/blueprints', '/ws/alpha/catalogue'],
      ['/agents', '/ws/alpha/catalogue'],
      ['/digests', '/ws/alpha/learning/digests'],
      ['/dream', '/ws/alpha/learning/dream'],
      ['/profiles', '/ws/alpha/projects'],
      ['/agents/scout/bag', '/ws/alpha/agents/scout/bag'],
      ['/', '/ws/alpha'],
    ];
    for (const [from, to] of expectations) {
      const router = createAppRouter({ initialSlug: 'alpha', initialEntries: [from] });
      renderRouter(router);
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(to);
      });
      cleanup();
      router.dispose();
    }
  });

  it('uses the default workspace when no active workspace is known', async () => {
    const router = createAppRouter({ initialEntries: ['/health'] });
    renderRouter(router);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/ws/default/health');
    });
  });
});

describe('workspace layout', () => {
  it('renders every route inside the shell with its page host', async () => {
    const router = createAppRouter({ initialEntries: ['/ws/alpha'] });
    renderRouter(router);
    await screen.findByTestId('app-shell');
    const seen = new Set<string>();
    for (const entry of APP_ROUTES) {
      if (seen.has(entry.path)) {
        continue;
      }
      seen.add(entry.path);
      const path = `/ws/alpha/${concrete(entry.path)}`.replace(/\/$/, '');
      await act(async () => {
        await router.navigate(path);
      });
      expect(await screen.findByTestId(entry.testId)).toBeInTheDocument();
      expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    }
  }, 60_000);

  it('sets the document title from the route', async () => {
    const router = createAppRouter({ initialEntries: ['/ws/alpha/tickets'] });
    renderRouter(router);
    await waitFor(() => {
      expect(document.title).toBe('Ticket Studio · Ambrosio');
    });
    await act(async () => {
      await router.navigate('/ws/alpha/queue');
    });
    await waitFor(() => {
      expect(document.title).toBe('Queue · Ambrosio');
    });
  });

  it('shows a workspace not found state for an unknown slug', async () => {
    const router = createAppRouter({ initialEntries: ['/ws/missing/queue'] });
    renderRouter(router);
    expect(await screen.findByTestId('workspace-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('app-shell')).toBeNull();
  });

  it('renders the not found page with the requested path as text', async () => {
    const router = createAppRouter({ initialEntries: ['/no/such/page'] });
    renderRouter(router);
    expect(await screen.findByTestId('not-found-page')).toBeInTheDocument();
    expect(screen.getByTestId('not-found-path')).toHaveTextContent('/no/such/page');
  });
});

describe('route errors', () => {
  it('shows the problem title with Retry and recovers when the page works again', async () => {
    healthState.fail = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const router = createAppRouter({ initialEntries: ['/ws/alpha/health'] });
    renderRouter(router);
    const alert = await screen.findByTestId('route-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Health exploded');
    expect(alert).toHaveTextContent('unavailable');
    expect(screen.getByRole('button', { name: 'Go to Today' })).toBeInTheDocument();
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();

    healthState.fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByTestId('health-page')).toBeInTheDocument();
    });
  });
});

describe('command palette and chat', () => {
  it('lists routes without params and opens settings through the shortcut', async () => {
    const user = userEvent.setup();
    const router = createAppRouter({ initialEntries: ['/ws/alpha/queue'] });
    renderRouter(router);
    await screen.findByTestId('app-shell');

    await user.keyboard('{Control>}k{/Control}');
    const palette = await screen.findByTestId('command-palette');
    expect(palette).toHaveTextContent('Signal rules');
    expect(palette).toHaveTextContent('Local models');
    expect(palette).not.toHaveTextContent('Debate arena');
    await user.keyboard('{Escape}');

    await user.keyboard('{Control>},{/Control}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/ws/alpha/settings');
    });
  });

  it('mounts one chat panel whose kind follows the route and closes on Escape', async () => {
    const user = userEvent.setup();
    const router = createAppRouter({ initialEntries: ['/ws/alpha/tickets'] });
    renderRouter(router);
    await screen.findByTestId('app-shell');
    expect(screen.queryByTestId('chat-host')).toBeNull();

    await user.click(screen.getByTestId('chat-toggle'));
    expect(screen.getAllByTestId('chat-host')).toHaveLength(1);
    expect(screen.getByTestId('chat-host')).toHaveAttribute('data-chat-kind', 'ticket');

    await act(async () => {
      await router.navigate('/ws/alpha/runs/run-1');
    });
    await waitFor(() => {
      expect(screen.getByTestId('chat-host')).toHaveAttribute('data-chat-kind', 'run');
    });

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByTestId('chat-host')).toBeNull();
    });

    await act(async () => {
      await router.navigate('/ws/alpha/health');
    });
    expect(screen.queryByTestId('chat-toggle')).toBeNull();
  });

  it('assigns chat kinds to the screens that have a chat skill', () => {
    const kinds = new Map(APP_ROUTES.map((entry) => [entry.path, entry.chatKind]));
    expect(kinds.get('library')).toBe('brain');
    expect(kinds.get('brain')).toBe('brain');
    expect(kinds.get('tickets')).toBe('ticket');
    expect(kinds.get('intake/:id')).toBe('intake');
    expect(kinds.get('plans/:id')).toBe('plan');
    expect(kinds.get('runs/:id')).toBe('run');
    expect(kinds.get('prs/:prId/review')).toBe('review');
    expect(kinds.get('sql')).toBe('sql');
    expect(kinds.get('outbox')).toBe('slack');
    expect(kinds.get('health')).toBeNull();
  });
});
