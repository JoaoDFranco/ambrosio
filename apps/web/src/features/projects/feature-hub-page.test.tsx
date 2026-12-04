// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the feature hub. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FeatureHubPage, HUB_SUMMARY_WORD_LIMIT } from './feature-hub-page';

const hooks = vi.hoisted(() => ({
  useFeatureHub: vi.fn(),
  useExportPackages: vi.fn(),
  useArchiveProject: vi.fn(),
}));

vi.mock('../../api/hooks/projects-v2', () => ({
  useFeatureHub: hooks.useFeatureHub,
  useExportPackages: hooks.useExportPackages,
  useArchiveProject: hooks.useArchiveProject,
}));
vi.mock('./project-brain-bindings-card', () => ({
  ProjectBrainBindingsCard: ({ projectSlug }: { projectSlug: string }) => (
    <div data-testid="bindings-card">{projectSlug}</div>
  ),
}));

const exportPackages = vi.fn();

function hubData(text: string, citations: readonly string[]): Record<string, unknown> {
  return {
    projectId: 'p1',
    artifactMatrix: [
      { artifact: 'ticket', state: 'present', ref: 'KEY-1' },
      { artifact: 'spec', state: 'stale', ref: 'abc123' },
      { artifact: 'pr', state: 'missing', ref: null },
    ],
    changelog: [{ at: '2026-01-01T00:00:00Z', text: 'Spec locked', ref: 'abc123' }],
    summary: { text, wordCount: text.split(/\s+/).length, citations },
    packageRecommendations: [
      { repoSlug: 'api', packageKey: 'team/reviewer', reason: 'Touches api' },
    ],
  };
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/projects/demo/hub']}>
      <Routes>
        <Route path="/projects/:projectSlug/hub" element={<FeatureHubPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  exportPackages.mockResolvedValue(undefined);
  hooks.useExportPackages.mockReturnValue({ mutateAsync: exportPackages, isPending: false });
  hooks.useArchiveProject.mockReturnValue({ mutate: vi.fn(), isPending: false });
  hooks.useFeatureHub.mockReturnValue({
    data: hubData('Parser ships soon. Tests pass.', ['team/parser@r2']),
    isLoading: false,
    isError: false,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('FeatureHubPage', () => {
  it('shows only the headline until the summary is opened', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('hub-headline')).toHaveTextContent('Parser ships soon.');
    expect(screen.queryByTestId('hub-summary')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('hub-level-1'));
    expect(screen.getByTestId('hub-summary')).toHaveTextContent('Tests pass.');
    expect(screen.getByText('team/parser')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-uncited')).not.toBeInTheDocument();
  });

  it('badges a summary without citations as uncited', async () => {
    const user = userEvent.setup();
    hooks.useFeatureHub.mockReturnValue({
      data: hubData('A claim with no source.', []),
      isLoading: false,
      isError: false,
    });
    renderPage();
    await user.click(screen.getByTestId('hub-level-1'));
    expect(screen.getByTestId('hub-uncited')).toHaveTextContent('uncited');
  });

  it('badges only the uncited sentence of a two-sentence summary', async () => {
    const user = userEvent.setup();
    hooks.useFeatureHub.mockReturnValue({
      data: hubData('Parser ships per team/parser@r2. Tests pass.', ['team/parser@r2']),
      isLoading: false,
      isError: false,
    });
    renderPage();
    await user.click(screen.getByTestId('hub-level-1'));
    expect(screen.getByTestId('hub-claim-0')).not.toHaveTextContent('uncited');
    expect(screen.getByTestId('hub-claim-1')).toHaveTextContent('uncited');
  });

  it('renders at most 180 words of an over-long summary', async () => {
    const user = userEvent.setup();
    const long = Array.from({ length: 260 }, (_, index) => `w${index}`).join(' ');
    hooks.useFeatureHub.mockReturnValue({
      data: hubData(long, ['team/parser@r2']),
      isLoading: false,
      isError: false,
    });
    renderPage();
    await user.click(screen.getByTestId('hub-level-1'));
    const shown = screen.getByTestId('hub-summary').querySelector('p')?.textContent ?? '';
    expect(shown.split(/\s+/)).toHaveLength(HUB_SUMMARY_WORD_LIMIT);
  });

  it('shows the artifact matrix tabs and mounts the brain bindings card', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('hub-level-2'));
    expect(screen.getByTestId('hub-rows-tickets')).toHaveTextContent('KEY-1');
    await user.click(screen.getByTestId('hub-tab-specs'));
    expect(screen.getByTestId('hub-rows-specs')).toHaveTextContent('stale');
    await user.click(screen.getByTestId('hub-tab-brain'));
    expect(screen.getByTestId('bindings-card')).toHaveTextContent('demo');
  });

  it('lists the changelog and repository recommendations without person fields', () => {
    renderPage();
    expect(screen.getByTestId('hub-changelog')).toHaveTextContent('Spec locked');
    const recommendations = screen.getByTestId('hub-recommendations');
    expect(recommendations).toHaveTextContent('api');
    expect(recommendations).toHaveTextContent('team/reviewer');
    expect(recommendations).not.toHaveTextContent(/owner|author|assignee/i);
  });

  it('exports the packages tagged with the feature slug', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('hub-export'));
    await waitFor(() => {
      expect(exportPackages).toHaveBeenCalledWith('feature:demo');
    });
    expect(await screen.findByTestId('hub-message')).toHaveTextContent('feature:demo');
  });
});
