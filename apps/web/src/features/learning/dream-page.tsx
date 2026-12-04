// SPDX-License-Identifier: Apache-2.0
/** Dream run history: mode, seven stage checkpoints and proposals grouped by risk class. */

/* eslint-disable react-refresh/only-export-components -- pure helpers are exported for tests */

import { assertNever } from '@ambrosio/kernel';
import type { DreamProposal, DreamRiskClass, DreamRunListResponse } from '@ambrosio/schemas';
import { useMemo } from 'react';
import { Link } from 'react-router';

import { useDreamRuns } from '../../api/hooks/learning';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { useWorkspacePath } from '../../lib/workspace-path';
import { DreamRunnerBar } from '../brain/dream-runner-bar';
import { DREAM_STAGE_NUMBERS } from '../brain/dream-stages';

export type DreamRunEntry = DreamRunListResponse['items'][number];

const RISK_CLASSES: readonly DreamRiskClass[] = ['A', 'B', 'C', 'D'];

function modeLabel(mode: NonNullable<DreamRunEntry['mode']>): string {
  switch (mode) {
    case 'wake_catchup':
      return 'Wake catch-up';
    case 'manual':
      return 'Manual';
    case 'cloud_worker':
      return 'Cloud worker';
    default:
      return assertNever(mode);
  }
}

function statusTone(status: DreamRunEntry['status']): BadgeTone {
  switch (status) {
    case 'running':
      return 'info';
    case 'completed':
      return 'success';
    case 'budget_stopped':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'cancelled':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function classLabel(riskClass: DreamRiskClass): string {
  switch (riskClass) {
    case 'A':
      return 'Class A: automatic, log only';
    case 'B':
      return 'Class B: needs review';
    case 'C':
      return 'Class C: needs review';
    case 'D':
      return 'Class D: needs review';
    default:
      return assertNever(riskClass);
  }
}

/** Groups proposals by risk class, always listing all four classes. */
export function groupProposals(
  proposals: readonly DreamProposal[],
): ReadonlyMap<DreamRiskClass, readonly DreamProposal[]> {
  const groups = new Map<DreamRiskClass, DreamProposal[]>();
  for (const riskClass of RISK_CLASSES) {
    groups.set(riskClass, []);
  }
  for (const proposal of proposals) {
    groups.get(proposal.riskClass)?.push(proposal);
  }
  return groups;
}

type RunViewProps = { readonly run: DreamRunEntry; readonly reviewPath: string };

function RunView({ run, reviewPath }: RunViewProps): React.JSX.Element {
  const committed = new Map((run.checkpoints ?? []).map((cp) => [cp.stage, cp.committedAt]));
  const groups = groupProposals(run.proposals ?? []);
  const shadow = run.shadow === true;
  const reviewable = run.shadow === false;
  return (
    <Card as="article" heading={`Run ${run.id.slice(0, 8)}`} data-testid={`dream-run-${run.id}`}>
      <div className="stack" data-gap="3">
        <div className="cluster" data-gap="2" data-wrap="true">
          <Badge tone={statusTone(run.status)}>{run.status}</Badge>
          {run.mode !== undefined ? (
            <Badge data-testid={`dream-run-mode-${run.id}`}>{modeLabel(run.mode)}</Badge>
          ) : null}
          {shadow ? (
            <Badge tone="info" data-testid={`dream-run-shadow-${run.id}`}>
              shadow, nothing to approve
            </Badge>
          ) : null}
          <span className="muted">{run.startedAt}</span>
        </div>
        <ol className="stack" data-gap="1" aria-label="Stage checkpoints">
          {DREAM_STAGE_NUMBERS.map((stage) => {
            const at = committed.get(stage);
            return (
              <li
                key={stage}
                data-testid={`dream-checkpoint-${run.id}-${stage}`}
                data-state={at === undefined ? 'pending' : 'committed'}
              >
                Stage {stage}: {at === undefined ? 'no checkpoint' : `committed ${at}`}
              </li>
            );
          })}
        </ol>
        {RISK_CLASSES.map((riskClass) => {
          const items = groups.get(riskClass) ?? [];
          if (items.length === 0) {
            return null;
          }
          return (
            <section
              key={riskClass}
              className="stack"
              data-gap="2"
              data-testid={`dream-class-${run.id}-${riskClass}`}
            >
              <h3>{classLabel(riskClass)}</h3>
              <ul className="stack" data-gap="1">
                {items.map((proposal) => (
                  <li key={proposal.id}>
                    {proposal.op} {proposal.units.join(', ')}
                  </li>
                ))}
              </ul>
              {riskClass !== 'A' && reviewable ? (
                <Link to={reviewPath} data-testid={`dream-review-${run.id}-${riskClass}`}>
                  Review proposals
                </Link>
              ) : null}
            </section>
          );
        })}
      </div>
    </Card>
  );
}

export function DreamPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const runs = useDreamRuns();
  const entries = useMemo(
    () => (runs.data?.pages ?? []).flatMap((page) => page.items),
    [runs.data],
  );

  return (
    <div className="stack" data-gap="6" data-testid="dream-page">
      <h1>Dream</h1>
      <DreamRunnerBar />
      <p className="muted">
        Dream only proposes. Class A changes are logged automatically; classes B, C and D wait for
        your review.
      </p>
      {runs.isError ? (
        <p role="alert" data-testid="dream-history-error">
          Run history could not be loaded.
        </p>
      ) : null}
      {!runs.isLoading && entries.length === 0 ? (
        <EmptyState title="No Dream runs yet" testId="dream-history-empty" />
      ) : null}
      {entries.map((run) => (
        <RunView key={run.id} run={run} reviewPath={workspacePath('brain/proposals')} />
      ))}
      {runs.hasNextPage === true ? (
        <Button
          size="sm"
          data-testid="dream-history-more"
          loading={runs.isFetchingNextPage}
          onClick={() => {
            void runs.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
    </div>
  );
}
