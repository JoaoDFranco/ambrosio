// SPDX-License-Identifier: Apache-2.0
/** Evaluation dashboard: stratum by arm matrix, miss breakdown, quarantined questions and run triggers. */

import { assertNever } from '@ambrosio/kernel';
import type { EvalArm, EvalRunView, FailureLabel, GoldenStratum } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';

import {
  useEvalRun,
  useGoldenQuestions,
  useStartEvalBaseline,
  useStartEvalRun,
} from '../../api/hooks/eval-v2';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';

type RunStatus = EvalRunView['status'];

function runTone(status: RunStatus): BadgeTone {
  switch (status) {
    case 'queued':
      return 'neutral';
    case 'running':
      return 'info';
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    default:
      return assertNever(status);
  }
}

function failureText(label: FailureLabel): string {
  switch (label) {
    case 'retrieval-miss':
      return 'Retrieval misses';
    case 'reading-miss':
      return 'Reading misses';
    case 'abstention-error':
      return 'Abstention errors';
    case 'accepted-false-premise':
      return 'Accepted false premises';
    case 'stale-claim-use':
      return 'Stale claim use';
    default:
      return assertNever(label);
  }
}

function formatNumber(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}

type Matrix = {
  readonly strata: readonly GoldenStratum[];
  readonly arms: readonly EvalArm[];
  readonly cells: ReadonlyMap<string, { readonly numerator: number; readonly denominator: number }>;
};

function cellKey(stratum: GoldenStratum, arm: EvalArm): string {
  return `${stratum}|${arm}`;
}

function buildMatrix(run: EvalRunView): Matrix {
  const strata: GoldenStratum[] = [];
  const arms: EvalArm[] = [];
  const cells = new Map<string, { numerator: number; denominator: number }>();
  for (const metric of run.metrics) {
    if (!strata.includes(metric.stratum)) {
      strata.push(metric.stratum);
    }
    if (!arms.includes(metric.arm)) {
      arms.push(metric.arm);
    }
    cells.set(cellKey(metric.stratum, metric.arm), {
      numerator: metric.numerator,
      denominator: metric.denominator,
    });
  }
  return { strata, arms, cells };
}

/** Shows one evaluation run at a time: the one named by the `run` query parameter, which starting a run from this page sets; with no parameter nothing is selected. */
export function EvalDashboardPage(): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const [notice, setNotice] = useState<string | null>(null);
  const runId = searchParams.get('run') ?? undefined;
  const runQuery = useEvalRun(runId);
  const quarantined = useGoldenQuestions({ status: 'quarantined' });
  const baseline = useStartEvalBaseline();
  const startRun = useStartEvalRun();

  const run = runQuery.data;
  const matrix = useMemo(() => (run === undefined ? undefined : buildMatrix(run)), [run]);
  const starting = baseline.isPending || startRun.isPending;

  const onStarted = (started: EvalRunView): void => {
    setSearchParams({ run: started.id });
    setNotice(`Evaluation run ${started.kind} is ${started.status}.`);
  };
  const onError = (error: { readonly title: string }): void => {
    setNotice(error.title);
  };

  const missTotal = run?.failureLabels.reduce((sum, item) => sum + item.count, 0) ?? 0;

  return (
    <div className="stack" data-gap="4" data-testid="eval-dashboard">
      <header className="stack" data-gap="2">
        <h1>Evaluation</h1>
        <div className="cluster" data-gap="2" data-wrap="true">
          {run !== undefined ? (
            <>
              <Badge tone={runTone(run.status)} data-testid="eval-run-status">
                {run.status}
              </Badge>
              <span className="muted" data-testid="eval-headline">
                {run.kind} run, {missTotal} {missTotal === 1 ? 'miss' : 'misses'} recorded
              </span>
            </>
          ) : (
            <span className="muted">No run selected.</span>
          )}
        </div>
        <div className="cluster" data-gap="2" data-wrap="true">
          <Button
            type="button"
            data-testid="eval-start-baseline"
            disabled={starting}
            onClick={() => {
              setNotice(null);
              baseline.mutate({}, { onSuccess: onStarted, onError });
            }}
          >
            Start baseline run
          </Button>
          <Button
            type="button"
            variant="primary"
            data-testid="eval-start-gate"
            disabled={starting}
            onClick={() => {
              setNotice(null);
              startRun.mutate({ kind: 'full' }, { onSuccess: onStarted, onError });
            }}
          >
            Start gate run
          </Button>
        </div>
      </header>

      <p role="status" aria-live="polite" data-testid="eval-status">
        {notice ?? ''}
      </p>

      {runQuery.isLoading && runId !== undefined ? <Skeleton lines={4} /> : null}
      {runQuery.isError ? <p role="alert">{runQuery.error.title}</p> : null}

      {run === undefined && !runQuery.isLoading ? (
        <EmptyState
          title="No evaluation run selected"
          description="Start a baseline or gate run to fill the matrix."
        />
      ) : null}

      {run !== undefined && matrix !== undefined ? (
        <section className="stack" data-gap="2" aria-label="Accuracy by stratum and arm">
          <h2>Correct answers by stratum and arm</h2>
          {matrix.strata.length === 0 ? (
            <p className="muted">This run has no results yet.</p>
          ) : (
            <table data-testid="eval-matrix">
              <thead>
                <tr>
                  <th scope="col">Stratum</th>
                  {matrix.arms.map((arm) => (
                    <th key={arm} scope="col">
                      {arm}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.strata.map((stratum) => (
                  <tr key={stratum}>
                    <th scope="row">{stratum}</th>
                    {matrix.arms.map((arm) => {
                      const cell = matrix.cells.get(cellKey(stratum, arm));
                      return (
                        <td key={arm} data-testid={`eval-cell-${stratum}-${arm}`}>
                          {cell === undefined ? 'n/a' : `${cell.numerator}/${cell.denominator}`}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <section className="stack" data-gap="2" aria-label="Miss breakdown">
            <h2>Miss breakdown</h2>
            <ul data-testid="eval-misses">
              {run.failureLabels.map((item) => (
                <li key={item.label} data-testid={`eval-miss-${item.label}`}>
                  {failureText(item.label)}: {item.count}
                </li>
              ))}
            </ul>
          </section>

          <details>
            <summary>Continual metrics</summary>
            <dl>
              <dt>Accuracy</dt>
              <dd>{formatNumber(run.continual.acc)}</dd>
              <dt>Backward transfer</dt>
              <dd>{formatNumber(run.continual.bwt)}</dd>
              <dt>Forward transfer</dt>
              <dd>{formatNumber(run.continual.fwt)}</dd>
            </dl>
          </details>
        </section>
      ) : null}

      <section className="stack" data-gap="2" aria-label="Quarantined questions">
        <h2>Quarantined questions</h2>
        {quarantined.isError ? <p role="alert">{quarantined.error.title}</p> : null}
        {quarantined.data !== undefined && quarantined.data.items.length === 0 ? (
          <p className="muted">No question is quarantined.</p>
        ) : null}
        <ul data-testid="eval-quarantined">
          {(quarantined.data?.items ?? []).map((question) => (
            <li key={question.id} data-testid={`eval-quarantined-${question.id}`}>
              <Badge>{question.stratum}</Badge> {question.question}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
