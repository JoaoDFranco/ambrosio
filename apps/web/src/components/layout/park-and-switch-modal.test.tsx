// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkspaceSlug } from '../../api/workspace';
import { BREADCRUMB_MAX_LENGTH, ParkAndSwitchModal } from './park-and-switch-modal';

const hooks = vi.hoisted(() => ({
  useProjects: vi.fn(),
  useHandoffPacket: vi.fn(),
  useParkProject: vi.fn(),
  useWorkspaces: vi.fn(),
}));

vi.mock('../../api/hooks/projects.js', () => ({
  useProjects: hooks.useProjects,
  useHandoffPacket: hooks.useHandoffPacket,
  useParkProject: hooks.useParkProject,
}));

vi.mock('../../api/hooks/workspaces.js', () => ({ useWorkspaces: hooks.useWorkspaces }));

const PACKET = {
  projectId: 'project-2',
  breadcrumbNote: 'Finish the retry test',
  worktreeState: {
    state: 'ok',
    value: [
      { path: '/work/api', branch: 'feature/retry', dirtyFiles: ['a.ts'], headSha: 'abcdef123456' },
    ],
  },
  openPrs: { state: 'unavailable', reason: 'host offline' },
  pendingTicketOps: { state: 'ok', value: { pendingOps: 2, unknownOps: 1, lastSyncAt: null } },
  pendingProposals: { state: 'ok', value: 3 },
  pendingContests: { state: 'unavailable', reason: 'contests are not loaded' },
  nextStep: { state: 'ok', value: { text: 'Run the retry suite', ref: 'run-1' } },
  parkedAt: '2026-01-01T12:00:00.000Z',
};

function Harness({
  initialPath,
  navigate,
  initialOpen = false,
  fetch: fetchOverride,
}: {
  readonly initialPath: string;
  readonly navigate: (path: string) => void;
  readonly initialOpen?: boolean;
  readonly fetch?: typeof fetch;
}): React.JSX.Element {
  const [open, setOpen] = useState(initialOpen);
  return (
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route
          path="*"
          element={
            <ParkAndSwitchModal
              open={open}
              onOpenChange={setOpen}
              navigate={navigate}
              fetch={fetchOverride}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

const parkMutate = vi.fn();

beforeEach(() => {
  parkMutate.mockReset();
  parkMutate.mockImplementation((_variables: unknown, options?: { onSuccess?: () => void }) => {
    options?.onSuccess?.();
  });
  hooks.useProjects.mockReturnValue({
    data: {
      items: [
        { slug: 'api-retries', title: 'API retries' },
        { slug: 'study-graphs', title: 'Study graphs' },
      ],
      nextCursor: null,
    },
    isLoading: false,
    isError: false,
    error: null,
  });
  hooks.useParkProject.mockReturnValue({ mutate: parkMutate, isPending: false });
  hooks.useHandoffPacket.mockImplementation((slug: string | undefined) => ({
    data: slug === undefined ? undefined : PACKET,
    isLoading: false,
    isError: false,
    error: null,
  }));
  hooks.useWorkspaces.mockReturnValue({
    data: {
      items: [
        {
          slug: 'ws-oss-feature',
          displayName: 'Feature',
          isDefault: true,
          state: 'active',
          repoCount: 1,
        },
        {
          slug: 'ws-oss-study',
          displayName: 'Study',
          isDefault: false,
          state: 'active',
          repoCount: 0,
        },
      ],
    },
    isLoading: false,
    isError: false,
    error: null,
  });
});

describe('ParkAndSwitchModal', () => {
  it('opens on Mod+P and prevents the browser print dialog', async () => {
    render(
      <Harness initialPath="/ws/ws-oss-feature/projects/api-retries/hub" navigate={vi.fn()} />,
    );
    expect(screen.queryByTestId('park-and-switch-modal')).not.toBeInTheDocument();

    const event = new KeyboardEvent('keydown', {
      key: 'p',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByTestId('park-and-switch-modal')).toBeInTheDocument();
    expect(screen.getByTestId('park-step')).toBeInTheDocument();
  });

  it('limits the breadcrumb to one line of 200 characters', async () => {
    render(
      <Harness
        initialPath="/ws/ws-oss-feature/projects/api-retries/hub"
        navigate={vi.fn()}
        initialOpen
      />,
    );

    const textarea = await screen.findByTestId('park-breadcrumb');
    fireEvent.change(textarea, { target: { value: `${'a'.repeat(250)}\nsecond line` } });

    const value = (textarea as HTMLTextAreaElement).value;
    expect(value.length).toBe(BREADCRUMB_MAX_LENGTH);
    expect(value).not.toContain('\n');
  });

  it('parks the current project, then loads the target packet in three sections', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    render(
      <Harness
        initialPath="/ws/ws-oss-feature/projects/api-retries/hub"
        navigate={navigate}
        initialOpen
      />,
    );

    await user.type(await screen.findByTestId('park-breadcrumb'), 'Pick up at the retry test');
    await user.click(screen.getByTestId('park-submit'));

    expect(parkMutate).toHaveBeenCalledWith(
      { projectSlug: 'api-retries', breadcrumb: 'Pick up at the retry test' },
      expect.anything(),
    );
    expect(await screen.findByTestId('choose-step')).toBeInTheDocument();
    expect(screen.queryByTestId('park-target-api-retries')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('park-target-study-graphs'));

    expect(navigate).toHaveBeenCalledWith('/ws/ws-oss-feature/projects/study-graphs/hub');
    expect(hooks.useHandoffPacket).toHaveBeenCalledWith('study-graphs');
    const where = screen.getByTestId('resume-where');
    expect(within(where).getByRole('heading', { name: 'Where you left off' })).toBeInTheDocument();
    expect(where).toHaveTextContent('Finish the retry test');
    expect(where).toHaveTextContent('feature/retry');
    expect(screen.getByTestId('resume-where-unavailable')).toHaveTextContent('host offline');
    const changed = screen.getByTestId('resume-changed');
    expect(
      within(changed).getByRole('heading', { name: 'What changed while away' }),
    ).toBeInTheDocument();
    expect(changed).toHaveTextContent('2 pending, 1 unknown');
    expect(changed).toHaveTextContent('Proposals waiting: 3');
    expect(screen.getByTestId('resume-changed-unavailable')).toHaveTextContent(
      'contests are not loaded',
    );
    const next = screen.getByTestId('resume-next');
    expect(within(next).getByRole('heading', { name: 'Exact next step' })).toBeInTheDocument();
    expect(next).toHaveTextContent('Run the retry suite');
  });

  it('skips the park step outside a project route', async () => {
    render(<Harness initialPath="/ws/ws-oss-feature/queue" navigate={vi.fn()} initialOpen />);

    expect(await screen.findByTestId('choose-step')).toBeInTheDocument();
    expect(screen.queryByTestId('park-step')).not.toBeInTheDocument();
    expect(parkMutate).not.toHaveBeenCalled();
  });

  it('probes the target workspace, then opens its hub and reads the packet with a target-scoped client', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response('ok')));
    const scopedSlugs: string[] = [];
    hooks.useHandoffPacket.mockImplementation((slug: string | undefined) => {
      scopedSlugs.push(`${slug ?? ''}@${useWorkspaceSlug()}`);
      return { data: PACKET, isLoading: false, isError: false, error: null };
    });
    render(
      <Harness
        initialPath="/ws/ws-oss-feature/queue"
        navigate={navigate}
        fetch={fetchMock}
        initialOpen
      />,
    );

    await user.type(await screen.findByLabelText('Project slug in ws-oss-study'), 'study-graphs');
    await user.click(screen.getByTestId('park-remote-ws-oss-study'));

    await waitFor(() => {
      expect(navigate.mock.calls).toEqual([['/ws/ws-oss-study/projects/study-graphs/hub']]);
    });
    expect(String(fetchMock.mock.calls[0]?.[0] as string | URL)).toContain('/ws/ws-oss-study/');
    expect(scopedSlugs).toContain('study-graphs@ws-oss-study');
    expect(await screen.findByTestId('resume-packet')).toBeInTheDocument();
  });

  it('shows a reconnect hint and does not navigate when the target session expired', async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response('', { status: 401 })));
    render(
      <Harness
        initialPath="/ws/ws-oss-feature/queue"
        navigate={navigate}
        fetch={fetchMock}
        initialOpen
      />,
    );

    await user.type(await screen.findByLabelText('Project slug in ws-oss-study'), 'study-graphs');
    await user.click(screen.getByTestId('park-remote-ws-oss-study'));

    expect(await screen.findByTestId('park-remote-reconnect-hint')).toHaveTextContent(
      'ambrosio open --workspace ws-oss-study',
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('resume-packet')).not.toBeInTheDocument();
  });

  it('says the workspace is waking while a hibernated target is probed', async () => {
    const user = userEvent.setup();
    hooks.useWorkspaces.mockReturnValue({
      data: {
        items: [
          {
            slug: 'ws-oss-study',
            displayName: 'Study',
            isDefault: false,
            state: 'hibernated',
            repoCount: 0,
          },
        ],
      },
      isLoading: false,
      isError: false,
      error: null,
    });
    const fetchMock = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined));
    render(
      <Harness
        initialPath="/ws/ws-oss-feature/queue"
        navigate={vi.fn()}
        fetch={fetchMock}
        initialOpen
      />,
    );

    await user.type(await screen.findByLabelText('Project slug in ws-oss-study'), 'study-graphs');
    await user.click(screen.getByTestId('park-remote-ws-oss-study'));

    expect(await screen.findByTestId('park-remote-opening')).toHaveTextContent(
      'Waking ws-oss-study',
    );
  });

  it('calls no model hook while loading a packet', async () => {
    const user = userEvent.setup();
    render(<Harness initialPath="/ws/ws-oss-feature/queue" navigate={vi.fn()} initialOpen />);

    await user.click(await screen.findByTestId('park-target-api-retries'));

    expect(Object.keys(hooks).sort()).toEqual([
      'useHandoffPacket',
      'useParkProject',
      'useProjects',
      'useWorkspaces',
    ]);
    expect(hooks.useHandoffPacket).toHaveBeenCalled();
  });
});
