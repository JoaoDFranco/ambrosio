// SPDX-License-Identifier: Apache-2.0
/** Local health screen backed by the platform health query hook. */

import { assertNever } from '@ambrosio/kernel';
import type { HealthResponse } from '@ambrosio/schemas';
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';

import { useHealth } from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { DataTable, type DataTableColumn } from '../../components/ui/data-table';
import { Skeleton } from '../../components/ui/skeleton';

// Default chosen: one minute between automatic health refetches.
// eslint-disable-next-line react-refresh/only-export-components -- exported interval is part of the screen contract
export const HEALTH_REFRESH_INTERVAL_MS = 60_000;

type HealthCheckRow = HealthResponse['checks'][number];

function overallLabel(status: HealthResponse['status']): string {
  switch (status) {
    case 'ok':
      return 'All checks passing';
    case 'degraded':
      return 'Degraded';
    case 'down':
      return 'Down';
    default:
      return assertNever(status);
  }
}

function checkTone(status: HealthCheckRow['status']): 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'ok':
      return 'success';
    case 'degraded':
      return 'warning';
    case 'down':
      return 'danger';
    default:
      return assertNever(status);
  }
}

function CheckStatusBadge({
  status,
}: {
  readonly status: HealthCheckRow['status'];
}): React.JSX.Element {
  const tone = checkTone(status);
  const Icon = status === 'ok' ? CheckCircle2 : status === 'degraded' ? AlertTriangle : XCircle;
  return (
    <Badge tone={tone}>
      <span className="cluster" data-gap="1">
        <Icon aria-hidden="true" focusable="false" size={14} />
        <span>{status}</span>
      </span>
    </Badge>
  );
}

const healthColumns: readonly DataTableColumn<HealthCheckRow>[] = [
  {
    id: 'name',
    header: 'Check',
    cell: (row) => <span data-testid={`health-check-${row.name}`}>{row.name}</span>,
    sortValue: (row) => row.name,
  },
  {
    id: 'status',
    header: 'Status',
    cell: (row) => <CheckStatusBadge status={row.status} />,
    sortValue: (row) => row.status,
  },
  {
    id: 'detail',
    header: 'Detail',
    cell: (row) => row.detail ?? '—',
    sortValue: (row) => row.detail ?? '',
  },
];

/** Renders local health checks with manual refresh and timed refetch. */
export function HealthPage(): React.JSX.Element {
  const healthQuery = useHealth({ refetchInterval: HEALTH_REFRESH_INTERVAL_MS });
  const showFailure = healthQuery.isError;
  const payload = healthQuery.data;
  const checking = healthQuery.isLoading && payload === undefined && !showFailure;

  const bannerStatus = showFailure ? 'down' : checking ? null : (payload?.status ?? 'down');

  return (
    <div className="stack" data-gap="6" data-testid="health-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <div
          role={showFailure || checking ? undefined : 'status'}
          data-testid="health-status"
          className="cluster"
          data-gap="2"
        >
          <h1>Health</h1>
          {checking ? (
            <Badge tone="neutral">Checking…</Badge>
          ) : (
            <Badge
              tone={
                bannerStatus === 'ok'
                  ? 'success'
                  : bannerStatus === 'degraded'
                    ? 'warning'
                    : 'danger'
              }
            >
              {bannerStatus === null ? 'Checking…' : overallLabel(bannerStatus)}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            void healthQuery.refetch();
          }}
        >
          Refresh
        </Button>
      </header>

      {showFailure ? (
        <div role="alert" className="stack" data-gap="2">
          <p>Server unreachable</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void healthQuery.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {checking ? <Skeleton lines={4} /> : null}

      {!showFailure && payload !== undefined ? (
        <>
          <p className="muted">Schema version {payload.schemaVersion}</p>
          <DataTable
            caption="Health checks"
            columns={healthColumns}
            rows={payload.checks}
            getRowId={(row) => row.name}
            testId="health-checks"
            onRowActivate={undefined}
            loading={healthQuery.isFetching && payload.checks.length === 0}
            error={null}
            empty={
              <p data-testid="health-checks-empty" className="muted">
                No checks reported.
              </p>
            }
          />
        </>
      ) : null}
    </div>
  );
}
