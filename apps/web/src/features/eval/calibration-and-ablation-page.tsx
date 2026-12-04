// SPDX-License-Identifier: Apache-2.0
/** Calibration reliability diagrams per judge flavour and the cumulative ablation deltas of a run. */

import {
  EVAL_ARMS,
  type CalibrationResponse,
  type EvalArm,
  type EvalRunView,
} from '@ambrosio/schemas';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';

import { useCalibration, useEvalRun } from '../../api/hooks/eval-v2';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';

type Flavour = CalibrationResponse['flavours'][number];
type Bin = Flavour['reliability'][number];

const PLOT_SIZE = 200;
const PLOT_MARGIN = 24;
const PLOT_INNER = PLOT_SIZE - PLOT_MARGIN * 2;

function toX(value: number): number {
  return PLOT_MARGIN + value * PLOT_INNER;
}

function toY(value: number): number {
  return PLOT_SIZE - PLOT_MARGIN - value * PLOT_INNER;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

type ReliabilityDiagramProps = { readonly flavour: Flavour };

function ReliabilityDiagram({ flavour }: ReliabilityDiagramProps): React.JSX.Element {
  const titleId = `reliability-title-${flavour.flavour}`;
  const populated = flavour.reliability.filter((bin: Bin) => bin.count > 0);
  const path = populated
    .map((bin, index) => `${index === 0 ? 'M' : 'L'}${toX(bin.predicted)},${toY(bin.observed)}`)
    .join(' ');
  return (
    <div className="stack" data-gap="2" data-testid={`reliability-${flavour.flavour}`}>
      <svg
        role="img"
        aria-labelledby={titleId}
        viewBox={`0 0 ${PLOT_SIZE} ${PLOT_SIZE}`}
        width={PLOT_SIZE}
        height={PLOT_SIZE}
        data-testid={`reliability-svg-${flavour.flavour}`}
      >
        <title id={titleId}>
          {`Reliability diagram for ${flavour.flavour}: predicted confidence against observed accuracy`}
        </title>
        <rect
          x={PLOT_MARGIN}
          y={PLOT_MARGIN}
          width={PLOT_INNER}
          height={PLOT_INNER}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.4}
        />
        <line
          x1={toX(0)}
          y1={toY(0)}
          x2={toX(1)}
          y2={toY(1)}
          stroke="currentColor"
          strokeDasharray="4 3"
          strokeOpacity={0.6}
        />
        {populated.length > 1 ? (
          <path d={path} fill="none" stroke="currentColor" strokeWidth={1.5} />
        ) : null}
        {populated.map((bin) => (
          <circle
            key={`${bin.lower}-${bin.upper}`}
            cx={toX(bin.predicted)}
            cy={toY(bin.observed)}
            r={3 + Math.min(4, Math.log10(bin.count + 1) * 2)}
            fill="currentColor"
          />
        ))}
        <text x={PLOT_SIZE / 2} y={PLOT_SIZE - 6} textAnchor="middle" fontSize={9}>
          Predicted
        </text>
        <text
          x={8}
          y={PLOT_SIZE / 2}
          textAnchor="middle"
          fontSize={9}
          transform={`rotate(-90 8 ${PLOT_SIZE / 2})`}
        >
          Observed
        </text>
      </svg>
      <table data-testid={`reliability-table-${flavour.flavour}`}>
        <caption>Reliability bins for {flavour.flavour}</caption>
        <thead>
          <tr>
            <th scope="col">Confidence band</th>
            <th scope="col">Predicted</th>
            <th scope="col">Observed</th>
            <th scope="col">Count</th>
          </tr>
        </thead>
        <tbody>
          {flavour.reliability.map((bin) => (
            <tr key={`${bin.lower}-${bin.upper}`}>
              <th scope="row">
                {bin.lower.toFixed(2)} to {bin.upper.toFixed(2)}
              </th>
              <td>{percent(bin.predicted)}</td>
              <td>{percent(bin.observed)}</td>
              <td>{bin.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type AblationRow = {
  readonly arm: EvalArm;
  readonly accuracy: number;
  readonly stepDelta: number | null;
  readonly cumulativeDelta: number | null;
};

function buildAblation(run: EvalRunView): readonly AblationRow[] {
  const totals = new Map<EvalArm, { numerator: number; denominator: number }>();
  for (const metric of run.metrics) {
    const entry = totals.get(metric.arm) ?? { numerator: 0, denominator: 0 };
    entry.numerator += metric.numerator;
    entry.denominator += metric.denominator;
    totals.set(metric.arm, entry);
  }
  const rows: AblationRow[] = [];
  let first: number | null = null;
  let previous: number | null = null;
  for (const arm of EVAL_ARMS) {
    const entry = totals.get(arm);
    if (entry === undefined || entry.denominator === 0) {
      continue;
    }
    const accuracy = entry.numerator / entry.denominator;
    rows.push({
      arm,
      accuracy,
      stepDelta: previous === null ? null : accuracy - previous,
      cumulativeDelta: first === null ? null : accuracy - first,
    });
    first ??= accuracy;
    previous = accuracy;
  }
  return rows;
}

function signed(value: number | null): string {
  if (value === null) {
    return 'baseline';
  }
  const points = (value * 100).toFixed(1);
  return `${value >= 0 ? '+' : ''}${points} points`;
}

/** Shows calibration for every judge flavour and, when a run is named by `run`, its ablation deltas. */
export function CalibrationAndAblationPage(): React.JSX.Element {
  const [searchParams] = useSearchParams();
  const runId = searchParams.get('run') ?? undefined;
  const calibration = useCalibration();
  const runQuery = useEvalRun(runId);
  const ablation = useMemo(
    () => (runQuery.data === undefined ? [] : buildAblation(runQuery.data)),
    [runQuery.data],
  );
  const flavours = calibration.data?.flavours ?? [];

  return (
    <div className="stack" data-gap="4" data-testid="calibration-page">
      <header className="stack" data-gap="2">
        <h1>Calibration and ablation</h1>
        <p className="muted" data-testid="calibration-headline">
          {flavours.length} judge {flavours.length === 1 ? 'flavour' : 'flavours'} measured.
        </p>
      </header>

      {calibration.isLoading ? <Skeleton lines={4} /> : null}
      {calibration.isError ? <p role="alert">{calibration.error.title}</p> : null}
      {calibration.isSuccess && flavours.length === 0 ? (
        <EmptyState
          title="No calibration data"
          description="Calibration appears once judge labels have been recorded."
        />
      ) : null}

      {flavours.map((flavour) => (
        <section
          key={flavour.flavour}
          className="stack"
          data-gap="2"
          aria-label={`Calibration for ${flavour.flavour}`}
          data-testid={`calibration-${flavour.flavour}`}
        >
          <h2>{flavour.flavour}</h2>
          <p data-testid={`brier-${flavour.flavour}`}>
            Brier score: {flavour.brier === null ? 'not enough labels' : flavour.brier.toFixed(3)}
          </p>
          <details open>
            <summary>Reliability diagram</summary>
            <ReliabilityDiagram flavour={flavour} />
          </details>
        </section>
      ))}

      <section className="stack" data-gap="2" aria-label="Ablation">
        <h2>Ablation</h2>
        {runId === undefined ? (
          <p className="muted">Open this page with a run to see ablation deltas.</p>
        ) : null}
        {runQuery.isError ? <p role="alert">{runQuery.error.title}</p> : null}
        {runQuery.data !== undefined && ablation.length === 0 ? (
          <p className="muted">The run has no arm results yet.</p>
        ) : null}
        {ablation.length > 0 ? (
          <table data-testid="ablation-table">
            <caption>Accuracy by arm with cumulative deltas</caption>
            <thead>
              <tr>
                <th scope="col">Arm</th>
                <th scope="col">Accuracy</th>
                <th scope="col">Step delta</th>
                <th scope="col">Cumulative delta</th>
              </tr>
            </thead>
            <tbody>
              {ablation.map((row) => (
                <tr key={row.arm} data-testid={`ablation-row-${row.arm}`}>
                  <th scope="row">{row.arm}</th>
                  <td>{percent(row.accuracy)}</td>
                  <td>{signed(row.stepDelta)}</td>
                  <td>{signed(row.cumulativeDelta)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
    </div>
  );
}
