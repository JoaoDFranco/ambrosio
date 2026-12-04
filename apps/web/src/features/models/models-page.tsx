// SPDX-License-Identifier: Apache-2.0
/** Models: job routing with cascade tiers, the allowed harness list and the bake-off. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever } from '@ambrosio/kernel';
import {
  MODEL_JOB_TYPES,
  type CascadeTier,
  type CreateBakeoffRequest,
  type LocalModelBakeoffResult,
  type LocalModelProfile,
  type ModelsResponse,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { isApiError } from '../../api/errors';
import { useLocalModels } from '../../api/hooks/admin';
import { useModels, useSettings, useStartBakeoff } from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { DataTable, type DataTableColumn } from '../../components/ui/data-table';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { useWorkspacePath } from '../../lib/workspace-path';

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** At least this many of 100 owner labels must agree for a bake-off arm to pass. */
export const OWNER_PRECISION_GATE = 97;

type JobProfile = ModelsResponse['profiles']['jobs'][string];
type JobRow = {
  readonly key: string;
  readonly profile: JobProfile;
  readonly tier: CascadeTier | undefined;
};

/** Cascade tier of a job, known only when a local profile lists the job. */
export function assignedTierOf(
  job: string,
  profiles: readonly LocalModelProfile[],
): CascadeTier | undefined {
  return profiles.find((profile) => profile.jobs.includes(job))?.assignedTier;
}

function providerLabel(provider: JobProfile['provider']): string {
  switch (provider) {
    case 'local':
      return 'Local runtime';
    case 'cursor':
      return 'Harness';
    case 'api':
      return 'Provider API';
    default:
      return assertNever(provider);
  }
}

export type PrecisionGate =
  | { readonly kind: 'not_measured' }
  | { readonly kind: 'pass'; readonly agreeing: number }
  | { readonly kind: 'fail'; readonly agreeing: number };

/** Applies the owner-label precision gate to one bake-off result. */
export function precisionGate(result: LocalModelBakeoffResult): PrecisionGate {
  if (result.ownerPrecisionPer100 === undefined) {
    return { kind: 'not_measured' };
  }
  return result.ownerPrecisionPer100 >= OWNER_PRECISION_GATE
    ? { kind: 'pass', agreeing: result.ownerPrecisionPer100 }
    : { kind: 'fail', agreeing: result.ownerPrecisionPer100 };
}

function GateBadge({ gate }: { readonly gate: PrecisionGate }): React.JSX.Element {
  switch (gate.kind) {
    case 'not_measured':
      return <Badge tone="neutral">Not measured</Badge>;
    case 'pass':
      return <Badge tone="success">{`Gate passed (${gate.agreeing}/100)`}</Badge>;
    case 'fail':
      return <Badge tone="danger">{`Gate failed (${gate.agreeing}/100)`}</Badge>;
    default:
      return assertNever(gate);
  }
}

const jobColumns: readonly DataTableColumn<JobRow>[] = [
  {
    id: 'job',
    header: 'Job',
    cell: (row) => <span data-testid={`models-job-${row.key}`}>{row.key}</span>,
    sortValue: (row) => row.key,
  },
  {
    id: 'tier',
    header: 'Cascade tier',
    cell: (row) => (row.tier === undefined ? '—' : <Badge tone="info">{row.tier}</Badge>),
    sortValue: (row) => row.tier ?? '',
  },
  {
    id: 'route',
    header: 'Routed through',
    cell: (row) => providerLabel(row.profile.provider),
    sortValue: (row) => row.profile.provider,
  },
  {
    id: 'model',
    header: 'Model profile',
    cell: (row) => row.profile.model ?? '—',
    sortValue: (row) => row.profile.model ?? '',
  },
  {
    id: 'family',
    header: 'Family',
    cell: (row) => row.profile.modelClass ?? '—',
    sortValue: (row) => row.profile.modelClass ?? '',
  },
];

const resultColumns: readonly DataTableColumn<LocalModelBakeoffResult>[] = [
  { id: 'profile', header: 'Profile', cell: (row) => row.profileId, sortValue: (r) => r.profileId },
  { id: 'job', header: 'Job', cell: (row) => row.job, sortValue: (r) => r.job },
  {
    id: 'schema',
    header: 'Schema adherence',
    cell: (row) => `${Math.round(row.schemaAdherence * 100)}%`,
    sortValue: (row) => row.schemaAdherence,
  },
  {
    id: 'latency',
    header: 'p95 latency',
    cell: (row) => `${Math.round(row.p95LatencyMs)} ms`,
    sortValue: (row) => row.p95LatencyMs,
  },
  {
    id: 'gate',
    header: 'Owner-label precision',
    cell: (row) => <GateBadge gate={precisionGate(row)} />,
    sortValue: (row) => row.ownerPrecisionPer100 ?? -1,
  },
];

function isModelJob(value: string): value is CreateBakeoffRequest['job'] {
  return (MODEL_JOB_TYPES as readonly string[]).includes(value);
}

export type ModelsPageProps = {
  readonly bakeoffResults?: readonly LocalModelBakeoffResult[];
};

/** Lists job routing, the allowed harnesses and starts bake-offs. */
export function ModelsPage({ bakeoffResults = [] }: ModelsPageProps): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const models = useModels();
  const settings = useSettings();
  const localModels = useLocalModels();
  const startBakeoff = useStartBakeoff();
  const [job, setJob] = useState<CreateBakeoffRequest['job']>(MODEL_JOB_TYPES[0]);

  const localProfiles = localModels.data?.items ?? [];
  const rows: readonly JobRow[] = Object.entries(models.data?.profiles.jobs ?? {}).map(
    ([key, profile]) => ({ key, profile, tier: assignedTierOf(key, localProfiles) }),
  );
  const allowedHarnesses = stringList(settings.data?.values['harness.allowed']);
  const bakeoffError =
    startBakeoff.error === null
      ? null
      : isApiError(startBakeoff.error)
        ? startBakeoff.error.title
        : 'The bake-off could not be started.';

  return (
    <div className="stack" data-gap="6" data-testid="models-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Models</h1>
        <Link to={workspacePath('admin/local-models')}>Local models admin</Link>
      </header>
      <p className="muted" data-testid="models-harness-note">
        Interactive turns run only through an allowed harness. Routes below apply to background
        jobs.
      </p>

      {models.isError ? (
        <div role="alert" className="stack" data-gap="2">
          <p>Model profiles could not be loaded.</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void models.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {models.isLoading ? <Skeleton lines={4} /> : null}

      {models.data !== undefined ? (
        <Card heading="Jobs" data-testid="models-jobs">
          <DataTable
            caption="Model routing by job"
            columns={jobColumns}
            rows={rows}
            getRowId={(row) => row.key}
            testId="models-job-table"
            empty={<p className="muted">No job profiles configured.</p>}
          />
        </Card>
      ) : null}

      <Card heading="Allowed harnesses" data-testid="harness-allowed">
        {allowedHarnesses.length === 0 ? (
          <p className="muted">No harness list reported.</p>
        ) : (
          <ul className="cluster" data-gap="2" data-wrap="true">
            {allowedHarnesses.map((harness) => (
              <li key={harness}>
                <Badge tone="neutral">{harness}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card heading="Bake-off" data-testid="models-bakeoff">
        <div className="cluster" data-gap="3" data-wrap="true">
          <Select
            label="Job"
            value={job}
            options={MODEL_JOB_TYPES.map((value) => ({ value, label: value }))}
            onValueChange={(value) => {
              if (isModelJob(value)) {
                setJob(value);
              }
            }}
            data-testid="models-bakeoff-job"
          />
          <Button
            type="button"
            variant="primary"
            disabled={startBakeoff.isPending}
            data-testid="models-bakeoff-start"
            onClick={() => {
              startBakeoff.mutate({ job });
            }}
          >
            Start bake-off
          </Button>
        </div>
        {bakeoffError !== null ? <p role="alert">{bakeoffError}</p> : null}
        {startBakeoff.data !== undefined ? (
          <p data-testid="models-bakeoff-started" className="muted">
            Bake-off for {startBakeoff.data.job} is {startBakeoff.data.status}.
          </p>
        ) : null}
        <p className="muted">
          A route passes the precision gate when at least {OWNER_PRECISION_GATE} of 100 owner labels
          agree. Adopting a local route is a settings change and never happens automatically.
        </p>
        <DataTable
          caption="Bake-off results"
          columns={resultColumns}
          rows={bakeoffResults}
          getRowId={(row) => `${row.profileId}:${row.job}`}
          testId="models-bakeoff-results"
          empty={<p className="muted">Results appear here once a bake-off completes.</p>}
        />
        {bakeoffResults.length > 0 ? (
          <p data-testid="models-bakeoff-recommendation">
            {bakeoffResults.filter((result) => precisionGate(result).kind === 'pass').length > 0
              ? `Recommended: ${bakeoffResults
                  .filter((result) => precisionGate(result).kind === 'pass')
                  .map((result) => result.profileId)
                  .join(', ')}. Adopt it from settings.`
              : 'No arm passed the gate; keep the current route.'}
          </p>
        ) : null}
      </Card>
    </div>
  );
}
