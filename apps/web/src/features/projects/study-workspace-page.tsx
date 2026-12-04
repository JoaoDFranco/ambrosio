// SPDX-License-Identifier: Apache-2.0
/** Study workspace: chapter navigation, book reader, margin Q&A and quiz drawer, same-day compile. */

import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';

import { useCompileStudy, useStudyTasks } from '../../api/hooks/projects-v2';
import { ChatPanel } from '../../components/ai/chat-panel';
import { useChatSession } from '../../components/ai/use-chat-session';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { useWorkspacePath } from '../../lib/workspace-path';
import { BookReaderPane } from '../library/book-reader-pane';

type DrawerTab = 'qa' | 'quiz';

type MarginDrawerProps = {
  readonly projectSlug: string;
  readonly quiz: readonly {
    readonly id: string;
    readonly title: string;
    readonly bodyMd: string;
  }[];
};

function MarginDrawer({ projectSlug, quiz }: MarginDrawerProps): React.JSX.Element {
  const [tab, setTab] = useState<DrawerTab>('qa');
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const session = useChatSession('brain', `project:${projectSlug}`);

  return (
    <aside className="stack" data-gap="3" data-testid="study-qa-drawer" aria-label="Margin">
      <div className="cluster" data-gap="2">
        <Button
          size="sm"
          data-testid="study-tab-qa"
          aria-pressed={tab === 'qa'}
          onClick={() => {
            setTab('qa');
          }}
        >
          Questions
        </Button>
        <Button
          size="sm"
          data-testid="study-tab-quiz"
          aria-pressed={tab === 'quiz'}
          onClick={() => {
            setTab('quiz');
          }}
        >
          Quiz
        </Button>
      </div>
      {tab === 'qa' ? (
        <ChatPanel
          kind="brain"
          skill="study-qa"
          messages={session.messages}
          status={session.status}
          onSend={session.send}
          onCancel={session.cancel}
          {...(session.error === undefined ? {} : { error: session.error })}
        />
      ) : (
        <ul className="stack" data-gap="2" data-testid="study-quiz">
          {quiz.length === 0 ? <li className="muted">No quiz questions yet.</li> : null}
          {quiz.map((item) => (
            <li key={item.id} className="stack" data-gap="1">
              <strong>{item.title}</strong>
              {revealed.has(item.id) ? (
                <p>{item.bodyMd}</p>
              ) : (
                <Button
                  size="sm"
                  data-testid={`study-quiz-reveal-${item.id}`}
                  onClick={() => {
                    setRevealed(new Set([...revealed, item.id]));
                  }}
                >
                  Show answer
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

export function StudyWorkspacePage(): React.JSX.Element {
  const params = useParams();
  const projectSlug = params['projectSlug'];
  const [search] = useSearchParams();
  const workspacePath = useWorkspacePath();
  const tasks = useStudyTasks(projectSlug, { limit: 100 });
  const compile = useCompileStudy();
  const [chapterId, setChapterId] = useState<string | undefined>();
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [message, setMessage] = useState<string | undefined>();

  if (projectSlug === undefined) {
    return <EmptyState title="No project selected" testId="study-workspace" />;
  }

  const items = tasks.data?.items ?? [];
  const chapters = items.filter((task) => task.kind === 'chapter');
  const quiz = items.filter((task) => task.kind === 'question');
  const bookKey = search.get('book') ?? `${projectSlug}/study`;
  const activeChapter = chapters.find((chapter) => chapter.id === chapterId) ?? chapters[0];

  const compileToday = async (): Promise<void> => {
    setMessage(undefined);
    try {
      const result = await compile.mutateAsync(projectSlug);
      setMessage(
        `${result.submitted} proposal${result.submitted === 1 ? '' : 's'} submitted; ${result.demotedToQuestion} demoted to questions.`,
      );
    } catch {
      setMessage('Today could not be compiled.');
    }
  };

  return (
    <div className="stack" data-gap="4" data-testid="study-workspace">
      <div className="cluster" data-gap="3">
        <h1>Study: {projectSlug}</h1>
        <Button
          variant="primary"
          data-testid="study-compile"
          loading={compile.isPending}
          onClick={() => {
            void compileToday();
          }}
        >
          Compile today
        </Button>
        <Button
          data-testid="study-drawer-toggle"
          aria-expanded={drawerOpen}
          onClick={() => {
            setDrawerOpen(!drawerOpen);
          }}
        >
          Margin
        </Button>
      </div>
      {message !== undefined ? (
        <p role="status" data-testid="study-compile-result">
          {message} <Link to={workspacePath('brain/proposals')}>Review proposals</Link>
        </p>
      ) : null}
      {tasks.isLoading ? <Skeleton /> : null}
      <div className="cluster" data-gap="4">
        <nav aria-label="Chapters" data-testid="study-chapters">
          <ol className="stack" data-gap="1">
            {chapters.map((chapter) => (
              <li key={chapter.id}>
                <Button
                  size="sm"
                  data-testid={`study-chapter-${chapter.id}`}
                  aria-current={activeChapter?.id === chapter.id ? 'true' : undefined}
                  onClick={() => {
                    setChapterId(chapter.id);
                  }}
                >
                  {chapter.title}
                </Button>
                {chapter.status === 'done' ? <Badge tone="success">done</Badge> : null}
              </li>
            ))}
          </ol>
        </nav>
        <div className="stack" data-gap="3">
          {activeChapter !== undefined ? (
            <p className="muted" data-testid="study-active-chapter">
              Current chapter: {activeChapter.title}
            </p>
          ) : null}
          <BookReaderPane bookKey={bookKey} />
        </div>
        {drawerOpen ? <MarginDrawer projectSlug={projectSlug} quiz={quiz} /> : null}
      </div>
    </div>
  );
}
