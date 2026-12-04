// SPDX-License-Identifier: Apache-2.0
/** Park the current project, then switch to another project or workspace and read its handoff packet. */
/* eslint-disable react-refresh/only-export-components -- the breadcrumb limit and normaliser are part of the public API */

import { PROJECT_SLUG_PATTERN } from '@ambrosio/schemas';
import type { ContextResumePacketShape } from '@ambrosio/schemas';
import { useEffect, useState } from 'react';
import { useMatch } from 'react-router';

import { useHandoffPacket, useParkProject, useProjects } from '../../api/hooks/projects.js';
import { useWorkspaces } from '../../api/hooks/workspaces.js';
import { getActiveWorkspaceSlug, WorkspaceScope } from '../../api/workspace.js';
import {
  createShortcutHandler,
  DEFAULT_BINDINGS,
  type ShortcutBindings,
} from '../../lib/shortcuts.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogFooter } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Kbd } from '../ui/kbd.js';
import { Skeleton } from '../ui/skeleton.js';
import { Textarea } from '../ui/textarea.js';
import { probeWorkspace, reconnectCommand } from './workspace-probe.js';

/** Longest breadcrumb the server accepts. */
export const BREADCRUMB_MAX_LENGTH = 200 as const;

const PROJECT_SLUG_REGEX = new RegExp(PROJECT_SLUG_PATTERN);

export type ParkAndSwitchModalProps = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly navigate: (path: string) => void;
  readonly bindings?: ShortcutBindings;
  readonly fetch?: typeof fetch;
};

type Step = 'park' | 'choose';

type RemoteTarget = { readonly workspaceSlug: string; readonly projectSlug: string };

type RemoteProgress =
  | { readonly kind: 'idle' }
  | { readonly kind: 'opening'; readonly slug: string; readonly waking: boolean }
  | { readonly kind: 'reconnect'; readonly slug: string }
  | { readonly kind: 'failed'; readonly slug: string; readonly message: string };

/** Collapses a breadcrumb to one line of at most {@link BREADCRUMB_MAX_LENGTH} characters. */
export function normaliseBreadcrumb(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').slice(0, BREADCRUMB_MAX_LENGTH);
}

function hubPath(workspaceSlug: string | undefined, projectSlug: string): string {
  const prefix = workspaceSlug === undefined ? '' : `/ws/${workspaceSlug}`;
  return `${prefix}/projects/${encodeURIComponent(projectSlug)}/hub`;
}

type SectionValue =
  | { readonly state: 'ok'; readonly value: unknown }
  | { readonly state: 'unavailable'; readonly reason: string };

type SectionProps = {
  readonly title: string;
  readonly testId: string;
  readonly sections: readonly SectionValue[];
  readonly children: React.ReactNode;
};

function Section({ title, testId, sections, children }: SectionProps): React.JSX.Element {
  const unavailable = sections.flatMap((section) =>
    section.state === 'unavailable' ? [section.reason] : [],
  );
  return (
    <section className="stack" data-gap="2" data-testid={testId}>
      <h3>{title}</h3>
      {children}
      {unavailable.map((reason) => (
        <p key={reason} className="muted" data-testid={`${testId}-unavailable`}>
          Unavailable: {reason}
        </p>
      ))}
    </section>
  );
}

export function ResumePacketView({
  packet,
}: {
  readonly packet: ContextResumePacketShape;
}): React.JSX.Element {
  const { worktreeState, openPrs, pendingTicketOps, pendingProposals, pendingContests, nextStep } =
    packet;
  return (
    <div className="stack" data-gap="4" data-testid="resume-packet">
      <Section title="Where you left off" testId="resume-where" sections={[worktreeState, openPrs]}>
        <p>{packet.breadcrumbNote ?? 'No breadcrumb note was left.'}</p>
        {worktreeState.state === 'ok' ? (
          <ul>
            {worktreeState.value.map((tree) => (
              <li key={tree.path}>
                {tree.branch} at {tree.headSha.slice(0, 7)}: {tree.dirtyFiles.length} changed files
              </li>
            ))}
          </ul>
        ) : null}
        {openPrs.state === 'ok' ? (
          <ul>
            {openPrs.value.map((pr) => (
              <li key={`${pr.repoSlug}#${pr.number}`}>
                {pr.repoSlug}#{pr.number} {pr.title} ({pr.checks})
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
      <Section
        title="What changed while away"
        testId="resume-changed"
        sections={[pendingTicketOps, pendingProposals, pendingContests]}
      >
        <ul>
          {pendingTicketOps.state === 'ok' ? (
            <li>
              Ticket operations: {pendingTicketOps.value.pendingOps} pending,{' '}
              {pendingTicketOps.value.unknownOps} unknown
            </li>
          ) : null}
          {pendingProposals.state === 'ok' ? (
            <li>Proposals waiting: {pendingProposals.value}</li>
          ) : null}
          {pendingContests.state === 'ok' ? (
            <li>Contests waiting: {pendingContests.value}</li>
          ) : null}
        </ul>
      </Section>
      <Section title="Exact next step" testId="resume-next" sections={[nextStep]}>
        {nextStep.state === 'ok' ? (
          <p>{nextStep.value === null ? 'No next step was recorded.' : nextStep.value.text}</p>
        ) : null}
      </Section>
    </div>
  );
}

function PacketPanel({ projectSlug }: { readonly projectSlug: string }): React.JSX.Element {
  const packet = useHandoffPacket(projectSlug);
  if (packet.isLoading) {
    return <Skeleton lines={5} testId="resume-packet-skeleton" />;
  }
  if (packet.isError) {
    return (
      <p role="alert" data-testid="resume-packet-error">
        {packet.error.title}
      </p>
    );
  }
  if (packet.data === undefined) {
    return <p className="muted">No handoff packet was saved for this project.</p>;
  }
  return <ResumePacketView packet={packet.data} />;
}

export function ParkAndSwitchModal({
  open,
  onOpenChange,
  navigate,
  bindings = DEFAULT_BINDINGS,
  fetch: fetchOverride,
}: ParkAndSwitchModalProps): React.JSX.Element {
  const projectMatch = useMatch('/ws/:slug/projects/:projectSlug/*');
  const workspaceMatch = useMatch('/ws/:slug/*');
  const workspaceSlug = workspaceMatch?.params.slug ?? getActiveWorkspaceSlug();
  const currentProject = projectMatch?.params.projectSlug;

  const projects = useProjects();
  const workspaces = useWorkspaces();
  const park = useParkProject();

  const [step, setStep] = useState<Step>(currentProject === undefined ? 'choose' : 'park');
  const [breadcrumb, setBreadcrumb] = useState('');
  const [target, setTarget] = useState<string | undefined>();
  const [parkError, setParkError] = useState<string | null>(null);
  const [remoteProjects, setRemoteProjects] = useState<Readonly<Record<string, string>>>({});
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteTarget, setRemoteTarget] = useState<RemoteTarget | undefined>();
  const [remoteProgress, setRemoteProgress] = useState<RemoteProgress>({ kind: 'idle' });

  useEffect(() => {
    const handler = createShortcutHandler(bindings, {
      park_and_switch: () => {
        onOpenChange(true);
      },
    });
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [bindings, onOpenChange]);

  useEffect(() => {
    if (open) {
      setStep(currentProject === undefined ? 'choose' : 'park');
      setBreadcrumb('');
      setTarget(undefined);
      setParkError(null);
      setRemoteError(null);
      setRemoteTarget(undefined);
      setRemoteProgress({ kind: 'idle' });
    }
  }, [open, currentProject]);

  const handlePark = (): void => {
    if (currentProject === undefined) {
      return;
    }
    setParkError(null);
    park.mutate(
      { projectSlug: currentProject, breadcrumb },
      {
        onSuccess: () => {
          setStep('choose');
        },
        onError: (error) => {
          setParkError(error.title);
        },
      },
    );
  };

  const handleChooseProject = (projectSlug: string): void => {
    setTarget(projectSlug);
    setRemoteTarget(undefined);
    navigate(hubPath(workspaceSlug, projectSlug));
  };

  const handleOpenRemote = (slug: string): void => {
    const projectSlug = (remoteProjects[slug] ?? '').trim();
    if (!PROJECT_SLUG_REGEX.test(projectSlug)) {
      setRemoteError('Enter the project slug to open in that workspace.');
      return;
    }
    setRemoteError(null);
    setRemoteTarget(undefined);
    const waking =
      workspaces.data?.items.find((item) => item.slug === slug)?.state === 'hibernated';
    setRemoteProgress({ kind: 'opening', slug, waking });
    void probeWorkspace(slug, fetchOverride).then((result) => {
      if (result.kind === 'ready') {
        setRemoteProgress({ kind: 'idle' });
        setTarget(undefined);
        setRemoteTarget({ workspaceSlug: slug, projectSlug });
        navigate(hubPath(slug, projectSlug));
        return;
      }
      if (result.kind === 'reconnect') {
        setRemoteProgress({ kind: 'reconnect', slug });
        return;
      }
      setRemoteProgress({ kind: 'failed', slug, message: result.message });
    });
  };

  const otherWorkspaces = (workspaces.data?.items ?? []).filter(
    (item) => item.slug !== workspaceSlug,
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        testId="park-and-switch-modal"
        title="Park and switch"
        description="Save where you are, then pick the project to continue with."
      >
        {step === 'park' && currentProject !== undefined ? (
          <div className="stack" data-gap="3" data-testid="park-step">
            <label className="stack" data-gap="1">
              <span>Breadcrumb for {currentProject} (optional, one line)</span>
              <Textarea
                data-testid="park-breadcrumb"
                rows={1}
                maxLength={BREADCRUMB_MAX_LENGTH}
                value={breadcrumb}
                onChange={(event) => {
                  setBreadcrumb(normaliseBreadcrumb(event.target.value));
                }}
              />
            </label>
            <p className="muted">
              {breadcrumb.length} of {BREADCRUMB_MAX_LENGTH} characters
            </p>
            {parkError !== null ? (
              <p role="alert" data-testid="park-error">
                {parkError}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                data-testid="park-submit"
                disabled={park.isPending}
                onClick={handlePark}
              >
                {park.isPending ? 'Parking…' : 'Park'}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="stack" data-gap="4" data-testid="choose-step">
            <section className="stack" data-gap="2">
              <h3>Projects in this workspace</h3>
              {projects.isLoading ? <Skeleton lines={3} testId="park-projects-skeleton" /> : null}
              {projects.isError ? <p role="alert">{projects.error.title}</p> : null}
              <ul className="stack" data-gap="1">
                {(projects.data?.items ?? [])
                  .filter((project) => project.slug !== currentProject)
                  .map((project) => (
                    <li key={project.slug}>
                      <Button
                        type="button"
                        variant={target === project.slug ? 'primary' : 'secondary'}
                        data-testid={`park-target-${project.slug}`}
                        onClick={() => handleChooseProject(project.slug)}
                      >
                        {project.title}
                      </Button>
                    </li>
                  ))}
              </ul>
            </section>
            {otherWorkspaces.length > 0 ? (
              <section className="stack" data-gap="2">
                <h3>Other workspaces</h3>
                {remoteError !== null ? <p role="alert">{remoteError}</p> : null}
                {remoteProgress.kind === 'opening' ? (
                  <p data-testid="park-remote-opening">
                    {remoteProgress.waking ? 'Waking' : 'Opening'} {remoteProgress.slug}…
                  </p>
                ) : null}
                {remoteProgress.kind === 'reconnect' ? (
                  <p role="alert" data-testid="park-remote-reconnect-hint">
                    This workspace needs a new session. Run{' '}
                    <Kbd>{reconnectCommand(remoteProgress.slug)}</Kbd>
                  </p>
                ) : null}
                {remoteProgress.kind === 'failed' ? (
                  <p role="alert" data-testid="park-remote-error">
                    Could not open {remoteProgress.slug}: {remoteProgress.message}
                  </p>
                ) : null}
                <ul className="stack" data-gap="2">
                  {otherWorkspaces.map((item) => (
                    <li key={item.slug} className="cluster" data-gap="2">
                      <span>
                        {item.displayName} <span className="muted">{item.slug}</span>
                      </span>
                      <Input
                        aria-label={`Project slug in ${item.slug}`}
                        value={remoteProjects[item.slug] ?? ''}
                        onChange={(event) => {
                          setRemoteProjects((prev) => ({
                            ...prev,
                            [item.slug]: event.target.value,
                          }));
                        }}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        data-testid={`park-remote-${item.slug}`}
                        onClick={() => handleOpenRemote(item.slug)}
                      >
                        Switch
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {target !== undefined ? <PacketPanel projectSlug={target} /> : null}
            {remoteTarget !== undefined ? (
              <WorkspaceScope slug={remoteTarget.workspaceSlug}>
                <PacketPanel projectSlug={remoteTarget.projectSlug} />
              </WorkspaceScope>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
