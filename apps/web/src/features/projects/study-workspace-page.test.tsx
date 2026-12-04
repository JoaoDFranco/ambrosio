// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the study workspace. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StudyWorkspacePage } from './study-workspace-page';

const hooks = vi.hoisted(() => ({
  useStudyTasks: vi.fn(),
  useCompileStudy: vi.fn(),
  useChatSession: vi.fn(),
}));

vi.mock('../../api/hooks/projects-v2', () => ({
  useStudyTasks: hooks.useStudyTasks,
  useCompileStudy: hooks.useCompileStudy,
}));
vi.mock('../../components/ai/use-chat-session', () => ({
  useChatSession: hooks.useChatSession,
}));
vi.mock('../library/book-reader-pane', () => ({
  BookReaderPane: ({ bookKey }: { bookKey: string }) => (
    <div data-testid="book-reader">{bookKey}</div>
  ),
}));

const compile = vi.fn();

function task(id: string, kind: string, title: string): Record<string, unknown> {
  return { id, projectId: 'p1', kind, title, bodyMd: `Answer ${id}`, status: 'open', position: 0 };
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/projects/learn-graphs/study']}>
      <Routes>
        <Route path="/projects/:projectSlug/study" element={<StudyWorkspacePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  compile.mockResolvedValue({ submitted: 2, demotedToQuestion: 1 });
  hooks.useCompileStudy.mockReturnValue({ mutateAsync: compile, isPending: false });
  hooks.useStudyTasks.mockReturnValue({
    isLoading: false,
    data: {
      items: [
        task('c1', 'chapter', 'Nodes and edges'),
        task('c2', 'chapter', 'Traversal'),
        task('q1', 'question', 'What is a cycle?'),
      ],
      nextCursor: null,
    },
  });
  hooks.useChatSession.mockReturnValue({
    messages: [],
    status: 'idle',
    error: undefined,
    send: vi.fn(),
    cancel: vi.fn(),
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('StudyWorkspacePage', () => {
  it('lists chapters and switches the current chapter', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('study-active-chapter')).toHaveTextContent('Nodes and edges');
    await user.click(screen.getByTestId('study-chapter-c2'));
    expect(screen.getByTestId('study-active-chapter')).toHaveTextContent('Traversal');
    expect(screen.getByTestId('book-reader')).toHaveTextContent('learn-graphs/study');
  });

  it('reveals quiz answers in the margin drawer', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('study-qa-drawer')).toBeInTheDocument();
    await user.click(screen.getByTestId('study-tab-quiz'));
    expect(screen.getByTestId('study-quiz')).toHaveTextContent('What is a cycle?');
    await user.click(screen.getByTestId('study-quiz-reveal-q1'));
    expect(screen.getByTestId('study-quiz')).toHaveTextContent('Answer q1');
  });

  it('compiles today into proposals and links to them', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('study-compile'));
    await waitFor(() => {
      expect(compile).toHaveBeenCalledWith('learn-graphs');
    });
    const result = await screen.findByTestId('study-compile-result');
    expect(result).toHaveTextContent('2 proposals submitted');
    expect(result.querySelector('a')?.getAttribute('href')).toContain('brain/proposals');
  });

  it('offers no ticket actions on a study project', () => {
    renderPage();
    expect(screen.queryByText(/ticket/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /ticket/i })).not.toBeInTheDocument();
  });
});
