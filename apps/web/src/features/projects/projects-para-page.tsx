// SPDX-License-Identifier: Apache-2.0
/** Projects by PARA kind: templates, work-in-progress warning, focus banner and handoff resume card. */

import {
  PARA_KINDS,
  PROJECT_TEMPLATES,
  type ContextResumePacketShape,
  type ParaKind,
  type ParaProjectShape,
  type ProjectTemplate,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { useHandoffPacket, useProjects } from '../../api/hooks/projects';
import {
  useArchiveProject,
  useCreateProject,
  useFocus,
  useSetFocus,
} from '../../api/hooks/projects-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { useWorkspacePath } from '../../lib/workspace-path';
import { useFocusMode } from './focus-mode';

const KIND_LABELS: Readonly<Record<ParaKind, string>> = {
  project: 'Projects',
  area: 'Areas',
  resource: 'Resources',
  archive: 'Archive',
};

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

type NewProjectDialogProps = {
  readonly open: boolean;
  readonly onClose: () => void;
};

function NewProjectDialog({ open, onClose }: NewProjectDialogProps): React.JSX.Element {
  const create = useCreateProject();
  const [slug, setSlug] = useState('');
  const [title, setTitle] = useState('');
  const [template, setTemplate] = useState<ProjectTemplate>('feature');
  const [message, setMessage] = useState<string | undefined>();
  const valid = SLUG_PATTERN.test(slug) && title.trim().length > 0;

  const submit = async (): Promise<void> => {
    setMessage(undefined);
    try {
      await create.mutateAsync({
        slug,
        title: title.trim(),
        template,
        ...(template === 'study' ? { ticketProvider: 'none' } : {}),
      });
      setSlug('');
      setTitle('');
      onClose();
    } catch {
      setMessage('The project could not be created.');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <DialogContent
        title="New project"
        description="Pick a template; study projects use no ticket provider."
        testId="projects-new-dialog"
      >
        <div className="stack" data-gap="3">
          <label className="stack" data-gap="1">
            <span className="field-label">Title</span>
            <Input
              data-testid="projects-new-title"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Slug</span>
            <Input
              data-testid="projects-new-slug"
              value={slug}
              onChange={(event) => {
                setSlug(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Template</span>
            <select
              className="input"
              data-testid="projects-new-template"
              value={template}
              onChange={(event) => {
                setTemplate(event.target.value as ProjectTemplate);
              }}
            >
              {PROJECT_TEMPLATES.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {message !== undefined ? (
            <p role="alert" data-testid="projects-new-error">
              {message}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            data-testid="projects-new-confirm"
            disabled={!valid}
            loading={create.isPending}
            onClick={() => {
              void submit();
            }}
          >
            Create
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type SectionValue<T> =
  | { readonly state: 'ok'; readonly value: T }
  | { readonly state: 'unavailable'; readonly reason: string };

function sectionText<T>(section: SectionValue<T>, render: (value: T) => string): string {
  switch (section.state) {
    case 'ok':
      return render(section.value);
    case 'unavailable':
      return `Unavailable: ${section.reason}`;
    default: {
      const exhaustive: never = section;
      return exhaustive;
    }
  }
}

type ResumeCardProps = {
  readonly projectSlug: string;
};

function ResumeCard({ projectSlug }: ResumeCardProps): React.JSX.Element | null {
  const query = useHandoffPacket(projectSlug);
  if (query.isLoading) {
    return <Skeleton />;
  }
  const packet: ContextResumePacketShape | undefined = query.data;
  if (packet === undefined) {
    return null;
  }
  return (
    <Card heading={`Resume ${projectSlug}`} data-testid="projects-resume-card">
      <ul className="stack" data-gap="1">
        {packet.breadcrumbNote !== null ? <li>Note: {packet.breadcrumbNote}</li> : null}
        <li>Parked at {packet.parkedAt}</li>
        <li>
          Worktrees: {sectionText(packet.worktreeState, (value) => `${value.length} tracked`)}
        </li>
        <li>Open pull requests: {sectionText(packet.openPrs, (value) => String(value.length))}</li>
        <li>Pending proposals: {sectionText(packet.pendingProposals, (value) => String(value))}</li>
        <li>Pending contests: {sectionText(packet.pendingContests, (value) => String(value))}</li>
        <li>
          Next step:{' '}
          {sectionText(packet.nextStep, (value) => (value === null ? 'none recorded' : value.text))}
        </li>
      </ul>
    </Card>
  );
}

export function ProjectsParaPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const projectsQuery = useProjects({ limit: 100 });
  const focusQuery = useFocus();
  const setFocus = useSetFocus();
  const archive = useArchiveProject();
  const focusMode = useFocusMode();
  const [kind, setKind] = useState<ParaKind>('project');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [resumeSlug, setResumeSlug] = useState<string | undefined>();

  const projects: readonly ParaProjectShape[] = projectsQuery.data?.items ?? [];
  const visible = projects.filter((project) => project.paraKind === kind);
  const focusedSlug = focusQuery.data?.projectSlug ?? focusMode.focusedSlug;
  const wipWarning = focusQuery.data?.wipWarning === true;
  const openRuns = focusQuery.data?.openRuns ?? 0;
  const activeResume = resumeSlug ?? focusedSlug ?? undefined;

  const enterFocus = (slug: string): void => {
    focusMode.enter(slug);
    setFocus.mutate({ projectSlug: slug });
  };
  const leaveFocus = (): void => {
    focusMode.leave();
    setFocus.mutate({ projectSlug: null });
  };

  return (
    <div className="stack" data-gap="4" data-testid="projects-page">
      <div className="cluster" data-gap="3">
        <h1>Projects</h1>
        {wipWarning ? (
          <Badge tone="warning" data-testid="projects-wip-badge">
            More than two feature projects have active runs
          </Badge>
        ) : null}
        <Button
          variant="primary"
          data-testid="projects-new"
          onClick={() => {
            setDialogOpen(true);
          }}
        >
          New project
        </Button>
      </div>
      {focusedSlug !== null ? (
        <div role="status" className="banner" data-testid="projects-focus-banner">
          Focus mode on {focusedSlug}: {focusMode.queuedCount} notification
          {focusMode.queuedCount === 1 ? '' : 's'} from other projects held.{' '}
          <Button size="sm" data-testid="projects-focus-leave" onClick={leaveFocus}>
            Leave focus
          </Button>
        </div>
      ) : null}
      {activeResume !== undefined ? <ResumeCard projectSlug={activeResume} /> : null}
      <Tabs
        value={kind}
        onValueChange={(value) => {
          setKind(PARA_KINDS.find((candidate) => candidate === value) ?? 'project');
        }}
      >
        <TabsList aria-label="PARA kinds">
          {PARA_KINDS.map((name) => (
            <TabsTrigger key={name} value={name} testId={`projects-tab-${name}`}>
              {KIND_LABELS[name]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {projectsQuery.isLoading ? <Skeleton /> : null}
      {projectsQuery.isError ? <p role="alert">Projects could not be loaded.</p> : null}
      {!projectsQuery.isLoading && !projectsQuery.isError && visible.length === 0 ? (
        <EmptyState title="Nothing here yet" description="No projects of this kind." />
      ) : null}
      <div className="stack" data-gap="3">
        {visible.map((project) => {
          const isFocused = project.slug === focusedSlug;
          return (
            <Card
              key={project.id}
              as="article"
              heading={project.title}
              data-testid={`project-card-${project.slug}`}
            >
              <div className="cluster" data-gap="2">
                <Badge data-testid={`project-template-${project.slug}`}>{project.template}</Badge>
                <Badge tone="info">Tickets: {project.ticketProvider}</Badge>
                <Badge tone={isFocused ? 'accent' : 'neutral'}>
                  {isFocused ? 'In focus' : 'Not in focus'}
                </Badge>
                {isFocused ? <Badge>Active runs: {openRuns}</Badge> : null}
              </div>
              <div className="cluster" data-gap="2">
                <Link to={workspacePath(`projects/${project.slug}/hub`)}>Hub</Link>
                {project.template === 'study' ? (
                  <Link to={workspacePath(`projects/${project.slug}/study`)}>Study</Link>
                ) : null}
                <Link to={workspacePath(`projects/${project.slug}/spec`)}>Spec</Link>
                <Button
                  size="sm"
                  data-testid={`project-resume-${project.slug}`}
                  onClick={() => {
                    setResumeSlug(project.slug);
                  }}
                >
                  Resume
                </Button>
                {project.paraKind === 'project' ? (
                  <Button
                    size="sm"
                    data-testid={`project-focus-${project.slug}`}
                    onClick={() => {
                      if (isFocused) {
                        leaveFocus();
                      } else {
                        enterFocus(project.slug);
                      }
                    }}
                  >
                    {isFocused ? 'Leave focus' : 'Focus'}
                  </Button>
                ) : null}
                {project.paraKind !== 'archive' ? (
                  <Button
                    size="sm"
                    data-testid={`project-archive-${project.slug}`}
                    loading={archive.isPending && archive.variables === project.slug}
                    onClick={() => {
                      archive.mutate(project.slug);
                    }}
                  >
                    Archive
                  </Button>
                ) : null}
              </div>
            </Card>
          );
        })}
      </div>
      <NewProjectDialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
        }}
      />
    </div>
  );
}
