// SPDX-License-Identifier: Apache-2.0
/** Project brain bindings: routing mode, mounted brains and where each effective value comes from. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever } from '@ambrosio/kernel';
import {
  TEAM_ROUTING_MODES,
  type BindingRole,
  type ProjectBrainsResponse,
  type TeamRoutingMode,
} from '@ambrosio/schemas';
import { Lock } from 'lucide-react';
import { useState } from 'react';

import { isApiError } from '../../api/errors';
import { useProjectBrains, usePutProjectBrains } from '../../api/hooks/projects';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';

export const ROUTING_ENVELOPE_LAYER = 'routing envelope';

function roleLabel(role: BindingRole): string {
  switch (role) {
    case 'write_team':
      return 'Read and write';
    case 'shared_fanout':
      return 'Read, shared fan-out';
    case 'read_only':
      return 'Read only';
    default:
      return assertNever(role);
  }
}

function isMode(value: string): value is TeamRoutingMode {
  return (TEAM_ROUTING_MODES as readonly string[]).includes(value);
}

export type EffectiveValue = {
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly layer: string;
  readonly locked: boolean;
};

/** Lists every effective routing value reported by the routing envelope. */
export function effectiveValues(data: ProjectBrainsResponse): readonly EffectiveValue[] {
  const { envelope } = data;
  const entry = (name: string, label: string, value: string): EffectiveValue => ({
    name,
    label,
    value,
    layer: ROUTING_ENVELOPE_LAYER,
    locked: false,
  });
  const values: EffectiveValue[] = [
    entry('mode', 'Routing mode', data.mode),
    entry('classificationCeiling', 'Classification ceiling', envelope.classificationCeiling),
    entry('sidecarAirgap', 'Sidecar air-gap', envelope.sidecarAirgap ? 'on' : 'off'),
    entry(
      'personalWriteEnabled',
      'Personal writes',
      envelope.personalWriteEnabled ? 'enabled' : 'disabled',
    ),
  ];
  for (const scope of envelope.allowedReadScopes) {
    values.push(entry(`read:${scope}`, `Readable scope ${scope}`, 'read'));
  }
  for (const target of envelope.targetTeamBrains) {
    values.push(
      entry(
        `write:${target.brainId}`,
        `Team write target ${target.brainId}`,
        roleLabel(target.bindingRole),
      ),
    );
  }
  return values;
}

function FilterChips({
  binding,
}: {
  readonly binding: ProjectBrainsResponse['bindings'][number];
}): React.JSX.Element {
  const { scopeFilter } = binding;
  const chips = [
    ...scopeFilter.repoFilter.map((value) => `repo ${value}`),
    ...scopeFilter.pathGlobs.map((value) => `path ${value}`),
    ...scopeFilter.domainPrefixes.map((value) => `domain ${value}`),
    ...scopeFilter.catalogFilter.map((value) => `catalogue ${value}`),
  ];
  if (chips.length === 0) {
    return <span className="muted">No scope filter</span>;
  }
  return (
    <span className="cluster" data-gap="1" data-wrap="true">
      {chips.map((chip) => (
        <Badge key={chip} tone="neutral">
          {chip}
        </Badge>
      ))}
    </span>
  );
}

export type ProjectBrainBindingsCardProps = {
  readonly projectSlug: string;
};

/** Shows and edits how a project routes between personal and team brains. */
export function ProjectBrainBindingsCard({
  projectSlug,
}: ProjectBrainBindingsCardProps): React.JSX.Element {
  const brains = useProjectBrains(projectSlug);
  const put = usePutProjectBrains();
  const [explainOpen, setExplainOpen] = useState(false);
  const data = brains.data;

  const forced = data !== undefined && data.envelope.sidecarAirgap;

  const changeMode = (mode: TeamRoutingMode): void => {
    if (data === undefined || forced) {
      return;
    }
    put.mutate({
      projectSlug,
      request: {
        mode,
        bindings: data.bindings.map((binding) => ({
          brainId: binding.brainId,
          bindingRole: binding.bindingRole,
          scopeFilter: binding.scopeFilter,
        })),
      },
    });
  };

  return (
    <Card heading="Brain bindings" data-testid="project-bindings">
      {brains.isLoading ? <Skeleton lines={3} /> : null}
      {brains.isError ? <p role="alert">Brain bindings could not be loaded.</p> : null}
      {data !== undefined ? (
        <div className="stack" data-gap="4">
          <div className="cluster" data-gap="3" data-wrap="true">
            <Select
              label="Binding mode"
              value={data.mode}
              disabled={forced}
              options={TEAM_ROUTING_MODES.map((value) => ({ value, label: value }))}
              onValueChange={(value) => {
                if (isMode(value)) {
                  changeMode(value);
                }
              }}
              data-testid="project-bindings-mode"
            />
            {forced ? (
              <Badge tone="warning" data-testid="project-bindings-forced">
                <Lock aria-hidden="true" focusable="false" size={12} /> sidecar_isolated is forced
              </Badge>
            ) : null}
          </div>
          {forced ? (
            <p className="muted">
              This project uses a sidecar package, so it stays isolated from shared brains and
              cannot leave sidecar_isolated mode.
            </p>
          ) : null}
          {put.isError ? (
            <p role="alert">
              {isApiError(put.error) ? put.error.title : 'The bindings could not be saved.'}
            </p>
          ) : null}

          <section aria-label="Mounted brains" className="stack" data-gap="2">
            <h3>Mounted brains</h3>
            {data.bindings.length === 0 ? (
              <p className="muted">No team brains are mounted; only the personal brain is used.</p>
            ) : (
              <ul className="stack" data-gap="2">
                {data.bindings.map((binding) => (
                  <li
                    key={binding.brainId}
                    className="cluster"
                    data-gap="3"
                    data-wrap="true"
                    data-testid={`project-binding-${binding.brainId}`}
                  >
                    <strong>{binding.brainId}</strong>
                    <Badge tone={binding.bindingRole === 'read_only' ? 'neutral' : 'info'}>
                      {roleLabel(binding.bindingRole)}
                    </Badge>
                    <FilterChips binding={binding} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="project-bindings-explain"
              onClick={() => {
                setExplainOpen(true);
              }}
            >
              Explain value
            </Button>
          </div>

          <Dialog open={explainOpen} onOpenChange={setExplainOpen}>
            <DialogContent
              title="Where each value comes from"
              description="Each effective value is shown with the source that reports it."
              testId="project-bindings-drawer"
            >
              <ul className="stack" data-gap="2">
                {effectiveValues(data).map((entry) => (
                  <li
                    key={entry.name}
                    className="cluster"
                    data-gap="3"
                    data-wrap="true"
                    data-testid={`binding-value-${entry.name}`}
                  >
                    <span>{entry.label}</span>
                    <code>{entry.value}</code>
                    <Badge tone="accent">{entry.layer}</Badge>
                    {entry.locked ? (
                      <span className="cluster" data-gap="1">
                        <Lock aria-hidden="true" focusable="false" size={12} />
                        <span className="muted">locked, read-only</span>
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
              <DialogFooter>
                <Button
                  type="button"
                  onClick={() => {
                    setExplainOpen(false);
                  }}
                >
                  Close
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      ) : null}
    </Card>
  );
}
