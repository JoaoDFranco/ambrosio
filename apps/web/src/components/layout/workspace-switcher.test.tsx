// SPDX-License-Identifier: Apache-2.0
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceSwitcher } from './workspace-switcher';

const hooks = vi.hoisted(() => ({ useWorkspaces: vi.fn() }));

vi.mock('../../api/hooks/workspaces.js', () => ({ useWorkspaces: hooks.useWorkspaces }));

const WORKSPACES = {
  items: [
    {
      slug: 'ws-oss-feature',
      displayName: 'Feature work',
      isDefault: true,
      state: 'active',
      repoCount: 2,
    },
    {
      slug: 'ws-oss-study',
      displayName: 'Study notes',
      isDefault: false,
      state: 'hibernated',
      repoCount: 0,
    },
  ],
};

function healthyFetch(): typeof fetch {
  return vi.fn<typeof fetch>(() => Promise.resolve(new Response('ok', { status: 200 })));
}

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

beforeEach(() => {
  hooks.useWorkspaces.mockReturnValue({
    data: WORKSPACES,
    isLoading: false,
    isError: false,
    error: null,
  });
});

describe('WorkspaceSwitcher', () => {
  it('lists workspaces with slug, state and default marker and navigates to the chosen workspace', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = healthyFetch();
    render(
      <WorkspaceSwitcher currentSlug="ws-oss-feature" navigate={navigate} fetch={fetchMock} />,
    );

    expect(screen.getByTestId('workspace-switcher')).toHaveTextContent('Feature work');
    await user.click(screen.getByTestId('workspace-switcher'));
    const menu = await screen.findByTestId('workspace-switcher-menu');
    const featureItem = within(menu).getByTestId('workspace-item-ws-oss-feature');
    expect(featureItem).toHaveTextContent('ws-oss-feature');
    expect(featureItem).toHaveTextContent('active');
    expect(featureItem).toHaveTextContent('default');
    expect(within(menu).getByTestId('workspace-item-ws-oss-study')).toHaveTextContent('hibernated');

    await user.click(within(menu).getByTestId('workspace-item-ws-oss-study'));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/ws/ws-oss-study/');
    });
    expect(vi.mocked(fetchMock).mock.calls[0]?.[0]).toBe('/api/v2/ws/ws-oss-study/health');
  });

  it('navigates straight to the current workspace without probing it', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = healthyFetch();
    render(
      <WorkspaceSwitcher currentSlug="ws-oss-feature" navigate={navigate} fetch={fetchMock} />,
    );

    await user.click(screen.getByTestId('workspace-switcher'));
    await user.click(await screen.findByTestId('workspace-item-ws-oss-feature'));

    expect(navigate).toHaveBeenCalledWith('/ws/ws-oss-feature/');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the reconnect command and stays put when the target answers 401', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    render(
      <WorkspaceSwitcher currentSlug="ws-oss-feature" navigate={navigate} fetch={fetchMock} />,
    );

    await user.click(screen.getByTestId('workspace-switcher'));
    await user.click(await screen.findByTestId('workspace-item-ws-oss-study'));

    const hint = await screen.findByTestId('workspace-reconnect-hint');
    expect(hint).toHaveTextContent('ambrosio open --workspace ws-oss-study');
    expect(hint.querySelector('kbd')).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows waking with a spinner for a hibernated workspace until the first response arrives', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    let release: (response: Response) => void = () => {};
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    render(
      <WorkspaceSwitcher currentSlug="ws-oss-feature" navigate={navigate} fetch={fetchMock} />,
    );

    await user.click(screen.getByTestId('workspace-switcher'));
    await user.click(await screen.findByTestId('workspace-item-ws-oss-study'));

    const item = await screen.findByTestId('workspace-item-ws-oss-study');
    expect(item).toHaveTextContent('waking');
    expect(within(item).getByRole('status', { name: 'Waking workspace' })).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    release(new Response('ok', { status: 200 }));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/ws/ws-oss-study/');
    });
  });

  it('reports a failed switch for other errors without navigating', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('offline')));
    render(
      <WorkspaceSwitcher currentSlug="ws-oss-feature" navigate={navigate} fetch={fetchMock} />,
    );

    await user.click(screen.getByTestId('workspace-switcher'));
    await user.click(await screen.findByTestId('workspace-item-ws-oss-study'));

    expect(await screen.findByTestId('workspace-switch-error')).toHaveTextContent('ws-oss-study');
    expect(navigate).not.toHaveBeenCalled();
  });
});
