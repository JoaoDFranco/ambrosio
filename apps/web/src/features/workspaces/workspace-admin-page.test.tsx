// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the workspace admin screen: tabs, repository collisions and the fixed budget. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceAdminPage, clockToMinutes, minutesToClock } from './workspace-admin-page';

const useHarnesses = vi.hoisted(() => vi.fn());
const usePreviewRouting = vi.hoisted(() => vi.fn());
const usePutSelfImprovementMatrix = vi.hoisted(() => vi.fn());
const useRoutingPolicy = vi.hoisted(() => vi.fn());
const useSelfImprovementMatrix = vi.hoisted(() => vi.fn());
const useSettings = vi.hoisted(() => vi.fn());
const useUpdateSettings = vi.hoisted(() => vi.fn());
const useToggles = vi.hoisted(() => vi.fn());
const useProjects = vi.hoisted(() => vi.fn());
const useUpdateProject = vi.hoisted(() => vi.fn());
const useTicketProvider = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/admin', () => ({
  useHarnesses,
  usePreviewRouting,
  usePutSelfImprovementMatrix,
  useRoutingPolicy,
  useSelfImprovementMatrix,
}));
vi.mock('../../api/hooks/platform', () => ({ useSettings, useToggles, useUpdateSettings }));
vi.mock('../../api/hooks/projects', () => ({ useProjects, useUpdateProject }));
vi.mock('../../api/hooks/tickets', () => ({ useTicketProvider }));

const updateProjectMutate = vi.fn();
const putMatrix = vi.fn();
const updateSettingsMutate = vi.fn();

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

beforeEach(() => {
  useToggles.mockReturnValue({
    data: {
      items: [{ key: 'attention.focusShield', mode: 'on', locked: true, setByLayer: 'core' }],
    },
  });
  useSettings.mockReturnValue({
    data: {
      values: {
        'tickets.provider': 'local_md',
        'harness.allowed': ['claude-code'],
        'notification.quietHours': { startMinutes: 1320, endMinutes: 420 },
        'notification.osPopups': false,
      },
    },
  });
  useUpdateSettings.mockReturnValue({
    mutate: updateSettingsMutate,
    isPending: false,
    isError: false,
    error: null,
  });
  useTicketProvider.mockReturnValue({
    data: {
      id: 'local_md',
      label: 'Local',
      capabilities: { boards: false, iterations: false, publish: true, search: true },
    },
  });
  useProjects.mockReturnValue({
    data: {
      items: [
        {
          slug: 'demo',
          title: 'Demo',
          ticketProvider: 'local_md',
        },
      ],
    },
  });
  useUpdateProject.mockReturnValue({ mutate: updateProjectMutate, isPending: false });
  useHarnesses.mockReturnValue({
    data: {
      items: [
        { kind: 'claude-code', binaryFound: true, versionCompatible: true, authReady: false },
      ],
    },
  });
  useRoutingPolicy.mockReturnValue({
    data: { airgapped: true, sidecar: false, rules: [] },
  });
  usePreviewRouting.mockReturnValue({ mutate: vi.fn(), isPending: false, data: undefined });
  useSelfImprovementMatrix.mockReturnValue({
    data: {
      suggestSkills: true,
      suggestSensors: false,
      suggestShellAliases: false,
      suggestHooks: false,
      autoRunTier3Harbor: false,
    },
  });
  usePutSelfImprovementMatrix.mockReturnValue({ mutate: putMatrix, isError: false, error: null });
});

afterEach(() => {
  vi.clearAllMocks();
});

function renderPage(): void {
  render(
    <MemoryRouter>
      <WorkspaceAdminPage />
    </MemoryRouter>,
  );
}

describe('WorkspaceAdminPage', () => {
  it('shows the ticket provider with readiness booleans on the first tab', () => {
    renderPage();

    expect(screen.getByTestId('admin-integrations')).toBeInTheDocument();
    expect(screen.getByTestId('admin-provider-readiness')).toHaveTextContent('publish: ready');
    expect(screen.getByTestId('admin-provider-readiness')).toHaveTextContent(
      'boards: not available',
    );
    expect(screen.getByTestId('admin-project-provider-demo')).toBeInTheDocument();
  });

  it('renders the repository collision error returned by the server', async () => {
    const user = userEvent.setup();
    updateProjectMutate.mockImplementation(
      (_variables: unknown, options: { onError: (value: unknown) => void }) => {
        options.onError({
          status: 409,
          code: 'conflict',
          title: 'Conflict',
          detail: 'Path belongs to a repository of workspace other.',
        });
      },
    );
    renderPage();

    await user.click(screen.getByTestId('admin-tab-repositories'));
    await user.click(within(screen.getByTestId('admin-repo-project')).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Demo' }));
    await user.type(screen.getByTestId('admin-repo-slug'), 'api');
    await user.type(screen.getByTestId('admin-repo-path'), '/work/api');
    await user.click(screen.getByTestId('admin-repo-add'));

    expect(updateProjectMutate.mock.calls[0]?.[0]).toEqual({
      projectSlug: 'demo',
      request: { repos: [{ repoSlug: 'api', path: '/work/api' }] },
    });
    expect(screen.getByTestId('admin-repo-error')).toHaveTextContent(
      'belongs to a repository of workspace other',
    );
  });

  it('merges a new repository with those already registered on the project', async () => {
    const user = userEvent.setup();
    updateProjectMutate.mockImplementation(
      (_variables: unknown, options: { onSuccess: () => void }) => {
        options.onSuccess();
      },
    );
    renderPage();
    await user.click(screen.getByTestId('admin-tab-repositories'));
    await user.click(within(screen.getByTestId('admin-repo-project')).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Demo' }));

    await user.type(screen.getByTestId('admin-repo-slug'), 'web');
    await user.type(screen.getByTestId('admin-repo-path'), '/work/web');
    await user.click(screen.getByTestId('admin-repo-add'));
    await user.type(screen.getByTestId('admin-repo-slug'), 'api');
    await user.type(screen.getByTestId('admin-repo-path'), '/work/api');
    await user.click(screen.getByTestId('admin-repo-add'));

    expect(updateProjectMutate.mock.calls[1]?.[0]).toEqual({
      projectSlug: 'demo',
      request: {
        repos: [
          { repoSlug: 'web', path: '/work/web' },
          { repoSlug: 'api', path: '/work/api' },
        ],
      },
    });
    expect(screen.getByTestId('admin-repo-rows')).toHaveTextContent('/work/web');
  });

  it('offers only none and local_md as a per-project ticket provider', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(
      within(screen.getByTestId('admin-project-provider-demo')).getByRole('combobox'),
    );

    const names = (await screen.findAllByRole('option')).map((option) => option.textContent);
    expect(names).toEqual(['none', 'local_md']);
  });

  it('shows the focus shield read-only when it is locked', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('admin-tab-notifications'));

    const shield = screen.getByTestId('admin-focus-shield');
    expect(within(shield).getByRole('switch')).toBeDisabled();
    expect(within(shield).getByRole('switch')).toBeChecked();
    expect(shield).toHaveTextContent('Locked by policy');
  });

  it('shows harness readiness and the air-gap state of the routing policy', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('admin-tab-routing'));

    expect(screen.getByTestId('admin-harness-claude-code')).toHaveTextContent('not signed in');
    expect(screen.getByTestId('admin-routing-policy')).toHaveTextContent('Air-gapped: local only');
  });

  it('saves a self-improvement matrix change', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('admin-tab-self-improvement'));
    await user.click(
      within(screen.getByTestId('admin-improvement-suggestSensors')).getByRole('checkbox'),
    );

    expect(putMatrix.mock.calls[0]?.[0]).toMatchObject({
      suggestSensors: true,
      suggestSkills: true,
    });
  });

  it('shows the daily notification budget as fixed text without any control', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('admin-tab-notifications'));

    const budget = screen.getByTestId('admin-notification-budget');
    expect(budget).toHaveTextContent('At most 2 priority-1 banners');
    expect(budget.querySelector('input,button,select,[role="switch"]')).toBeNull();
    expect(screen.getByTestId('admin-quiet-start')).toHaveValue('22:00');
  });

  it('converts quiet hour clocks both ways', () => {
    expect(minutesToClock(420)).toBe('07:00');
    expect(clockToMinutes('22:30')).toBe(1350);
    expect(clockToMinutes('25:00')).toBeNull();
  });
});
