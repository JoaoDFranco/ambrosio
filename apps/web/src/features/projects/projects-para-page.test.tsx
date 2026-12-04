// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the PARA projects screen. */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectsParaPage } from './projects-para-page';

const hooks = vi.hoisted(() => ({
  useProjects: vi.fn(),
  useHandoffPacket: vi.fn(),
  useCreateProject: vi.fn(),
  useArchiveProject: vi.fn(),
  useFocus: vi.fn(),
  useSetFocus: vi.fn(),
  useFocusMode: vi.fn(),
}));

vi.mock('../../api/hooks/projects', () => ({
  useProjects: hooks.useProjects,
  useHandoffPacket: hooks.useHandoffPacket,
}));
vi.mock('../../api/hooks/projects-v2', () => ({
  useCreateProject: hooks.useCreateProject,
  useArchiveProject: hooks.useArchiveProject,
  useFocus: hooks.useFocus,
  useSetFocus: hooks.useSetFocus,
}));
vi.mock('./focus-mode', () => ({ useFocusMode: hooks.useFocusMode }));

const createProject = vi.fn();
const archiveProject = vi.fn();
const setFocus = vi.fn();

function project(slug: string, template: string, paraKind = 'project'): Record<string, unknown> {
  return {
    id: `id-${slug}`,
    slug,
    title: `Title ${slug}`,
    paraKind,
    template,
    ticketProvider: template === 'study' ? 'none' : 'local_md',
    teamRoutingMode: 'personal_only',
    archivedAt: null,
    focus: false,
  };
}

function useProjectsReturn(items: readonly Record<string, unknown>[]): void {
  hooks.useProjects.mockReturnValue({ data: { items, nextCursor: null }, isLoading: false });
}

function focusReturn(projectSlug: string | null, wipWarning: boolean, openRuns = 0): void {
  hooks.useFocus.mockReturnValue({ data: { projectSlug, wipWarning, openRuns } });
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <ProjectsParaPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  createProject.mockResolvedValue({});
  hooks.useCreateProject.mockReturnValue({ mutateAsync: createProject, isPending: false });
  hooks.useArchiveProject.mockReturnValue({
    mutate: archiveProject,
    isPending: false,
    variables: undefined,
  });
  hooks.useSetFocus.mockReturnValue({ mutate: setFocus });
  hooks.useHandoffPacket.mockReturnValue({ data: undefined, isLoading: false });
  hooks.useFocusMode.mockReturnValue({
    focusedSlug: null,
    queuedCount: 0,
    enter: vi.fn(),
    leave: vi.fn(),
  });
  useProjectsReturn([project('alpha', 'feature'), project('bravo', 'study')]);
  focusReturn(null, false);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ProjectsParaPage', () => {
  it('shows the warning badge when the server flags more than two feature projects with active runs', () => {
    focusReturn('alpha', true, 3);
    renderPage();
    expect(screen.getByTestId('projects-wip-badge')).toBeInTheDocument();
  });

  it('shows no warning badge with two or fewer feature projects running', () => {
    focusReturn('alpha', false, 2);
    renderPage();
    expect(screen.queryByTestId('projects-wip-badge')).not.toBeInTheDocument();
  });

  it('shows the focus banner with the queued notification count', () => {
    focusReturn('alpha', false);
    hooks.useFocusMode.mockReturnValue({
      focusedSlug: 'alpha',
      queuedCount: 4,
      enter: vi.fn(),
      leave: vi.fn(),
    });
    renderPage();
    expect(screen.getByTestId('projects-focus-banner')).toHaveTextContent('4 notifications');
  });

  it('renders each project card with its template and ticket provider', () => {
    renderPage();
    const study = screen.getByTestId('project-card-bravo');
    expect(within(study).getByTestId('project-template-bravo')).toHaveTextContent('study');
    expect(study).toHaveTextContent('Tickets: none');
    expect(screen.getByTestId('project-card-alpha')).toHaveTextContent('Tickets: local_md');
  });

  it('lists only projects of the selected PARA kind', async () => {
    const user = userEvent.setup();
    useProjectsReturn([project('alpha', 'feature'), project('old', 'feature', 'archive')]);
    renderPage();
    expect(screen.queryByTestId('project-card-old')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('projects-tab-archive'));
    expect(screen.getByTestId('project-card-old')).toBeInTheDocument();
    expect(screen.queryByTestId('project-card-alpha')).not.toBeInTheDocument();
  });

  it('creates a study project with the no-ticket provider', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('projects-new'));
    await user.type(screen.getByTestId('projects-new-title'), 'Learn graphs');
    await user.type(screen.getByTestId('projects-new-slug'), 'learn-graphs');
    await user.selectOptions(screen.getByTestId('projects-new-template'), 'study');
    await user.click(screen.getByTestId('projects-new-confirm'));
    await waitFor(() => {
      expect(createProject).toHaveBeenCalledWith({
        slug: 'learn-graphs',
        title: 'Learn graphs',
        template: 'study',
        ticketProvider: 'none',
      });
    });
  });

  it('archives a project from its card', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('project-archive-alpha'));
    expect(archiveProject).toHaveBeenCalledWith('alpha');
  });

  it('renders the handoff packet on the resume card', async () => {
    const user = userEvent.setup();
    hooks.useHandoffPacket.mockReturnValue({
      isLoading: false,
      data: {
        projectId: 'id-alpha',
        breadcrumbNote: 'finish the parser',
        worktreeState: { state: 'ok', value: [] },
        openPrs: { state: 'unavailable', reason: 'offline' },
        pendingTicketOps: {
          state: 'ok',
          value: { pendingOps: 0, unknownOps: 0, lastSyncAt: null },
        },
        pendingProposals: { state: 'ok', value: 3 },
        pendingContests: { state: 'ok', value: 1 },
        nextStep: { state: 'ok', value: { text: 'Review the diff', ref: 'pr#1' } },
        parkedAt: '2026-01-01T00:00:00Z',
      },
    });
    renderPage();
    await user.click(screen.getByTestId('project-resume-alpha'));
    const card = screen.getByTestId('projects-resume-card');
    expect(card).toHaveTextContent('finish the parser');
    expect(card).toHaveTextContent('Pending proposals: 3');
    expect(card).toHaveTextContent('Unavailable: offline');
    expect(card).toHaveTextContent('Review the diff');
  });
});
