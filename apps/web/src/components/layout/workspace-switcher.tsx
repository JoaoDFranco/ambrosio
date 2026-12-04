// SPDX-License-Identifier: Apache-2.0
/** Header menu that lists workspaces and opens one after confirming its session works. */
/* eslint-disable react-refresh/only-export-components -- the reconnect command helper is part of the public API */

import { ChevronDown } from 'lucide-react';
import { useState } from 'react';

import { useWorkspaces } from '../../api/hooks/workspaces.js';
import { Badge, type BadgeTone } from '../ui/badge.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Kbd } from '../ui/kbd.js';
import { Spinner } from '../ui/spinner.js';
import { probeWorkspace, reconnectCommand } from './workspace-probe.js';

export type WorkspaceSwitcherProps = {
  readonly currentSlug?: string;
  readonly navigate: (path: string) => void;
  readonly fetch?: typeof fetch;
};

type SwitchProgress =
  | { readonly kind: 'idle' }
  | { readonly kind: 'opening'; readonly slug: string; readonly waking: boolean }
  | { readonly kind: 'reconnect'; readonly slug: string }
  | { readonly kind: 'failed'; readonly slug: string; readonly message: string };

function stateTone(state: string): BadgeTone {
  if (state === 'active') {
    return 'success';
  }
  if (state === 'hibernated') {
    return 'warning';
  }
  return 'neutral';
}

export { reconnectCommand };

export function WorkspaceSwitcher({
  currentSlug,
  navigate,
  fetch: fetchOverride,
}: WorkspaceSwitcherProps): React.JSX.Element {
  const workspaces = useWorkspaces();
  const [progress, setProgress] = useState<SwitchProgress>({ kind: 'idle' });

  const items = workspaces.data?.items ?? [];
  const current = items.find((item) => item.slug === currentSlug);

  const openWorkspace = (slug: string, hibernated: boolean): void => {
    if (slug === currentSlug) {
      navigate(`/ws/${slug}/`);
      return;
    }
    setProgress({ kind: 'opening', slug, waking: hibernated });
    void probeWorkspace(slug, fetchOverride).then((result) => {
      if (result.kind === 'ready') {
        setProgress({ kind: 'idle' });
        navigate(`/ws/${slug}/`);
        return;
      }
      if (result.kind === 'reconnect') {
        setProgress({ kind: 'reconnect', slug });
        return;
      }
      setProgress({ kind: 'failed', slug, message: result.message });
    });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="btn"
          data-variant="ghost"
          data-size="sm"
          data-testid="workspace-switcher"
          aria-label="Switch workspace"
        >
          <span>{current?.displayName ?? currentSlug ?? 'Workspaces'}</span>
          <ChevronDown aria-hidden="true" focusable="false" size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent testId="workspace-switcher-menu" align="start">
        <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
        {workspaces.isLoading ? <Spinner label="Loading workspaces" /> : null}
        {workspaces.isError ? (
          <p role="alert" className="muted">
            {workspaces.error.title}
          </p>
        ) : null}
        {items.map((item) => {
          const hibernated = item.state === 'hibernated';
          const opening = progress.kind === 'opening' && progress.slug === item.slug;
          return (
            <DropdownMenuItem
              key={item.slug}
              testId={`workspace-item-${item.slug}`}
              onSelect={(event) => {
                event.preventDefault();
                openWorkspace(item.slug, hibernated);
              }}
            >
              <span className="cluster" data-gap="2">
                <span>{item.displayName}</span>
                <span className="muted">{item.slug}</span>
                <Badge tone={stateTone(item.state)}>{item.state}</Badge>
                {item.isDefault ? <Badge tone="accent">default</Badge> : null}
                {opening ? (
                  <span className="cluster" data-gap="1">
                    <Spinner label={progress.waking ? 'Waking workspace' : 'Opening workspace'} />
                    <span>{progress.waking ? 'waking' : 'opening'}</span>
                  </span>
                ) : null}
              </span>
            </DropdownMenuItem>
          );
        })}
        {progress.kind === 'reconnect' ? (
          <p role="alert" data-testid="workspace-reconnect-hint">
            This workspace needs a new session. Run <Kbd>{reconnectCommand(progress.slug)}</Kbd>
          </p>
        ) : null}
        {progress.kind === 'failed' ? (
          <p role="alert" data-testid="workspace-switch-error">
            Could not open {progress.slug}: {progress.message}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
