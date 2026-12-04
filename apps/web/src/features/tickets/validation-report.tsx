// SPDX-License-Identifier: Apache-2.0
/** Definition-of-Ready validation report for Ticket Studio. */

/* eslint-disable react-refresh/only-export-components -- readiness helper is shared with publish flow */

import type { TicketValidationResponse } from '@ambrosio/schemas';

import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Skeleton } from '../../components/ui/skeleton';

export type ValidationReportProps = {
  readonly report: TicketValidationResponse | null;
  readonly loading?: boolean;
  readonly validating?: boolean;
  readonly onValidate?: () => void;
};

function rulePasses(result: TicketValidationResponse['results'][number]): boolean {
  if (result.rule === 'unknown-rule') {
    return false;
  }
  return result.passed;
}

function isGranularityProposal(result: TicketValidationResponse['results'][number]): boolean {
  return result.splitProposal === true && !result.passed;
}

function ruleSeverityLabel(result: TicketValidationResponse['results'][number]): string {
  if (result.severity !== undefined) {
    return result.severity;
  }
  if (!result.passed || result.rule === 'unknown-rule') {
    return 'error';
  }
  return 'info';
}

/** Fail closed when the server marks ready but any rule failed or an unknown rule appears. */
export function isValidationReady(report: TicketValidationResponse | null | undefined): boolean {
  if (report?.ready !== true) {
    return false;
  }
  return report.results.every((row) => rulePasses(row));
}

export function ValidationReport({
  report,
  loading = false,
  validating = false,
  onValidate,
}: ValidationReportProps): React.JSX.Element {
  if (loading) {
    return (
      <div data-testid="validation-report" className="panel tinted">
        <header className="tinted-header">Validation</header>
        <div className="card stack" data-gap="4">
          <Skeleton lines={4} />
        </div>
      </div>
    );
  }

  const ready = isValidationReady(report);
  const results = report?.results ?? [];
  const ruleRows = results;
  const splitRows = results.filter((row) => isGranularityProposal(row));

  return (
    <div data-testid="validation-report" className="panel tinted">
      <header className="tinted-header cluster" data-gap="3" data-wrap="true">
        <span>Validation</span>
        {ready ? (
          <Badge tone="success">
            <span>Ready</span>
          </Badge>
        ) : (
          <Badge tone="warning">
            <span>Not ready</span>
          </Badge>
        )}
        {onValidate !== undefined ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={validating}
            onClick={onValidate}
          >
            {validating ? 'Validating…' : 'Run validation'}
          </Button>
        ) : null}
      </header>
      <div className="card stack" data-gap="4">
        {results.length === 0 ? <p className="muted">No validation results yet.</p> : null}
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Rule</th>
              <th scope="col">Severity</th>
              <th scope="col">Section</th>
              <th scope="col">Message</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {ruleRows.map((row, index) => {
              const passed = rulePasses(row);
              const rowKey = `${row.rule}:${row.section ?? ''}:${index}`;
              return (
                <tr key={rowKey} data-testid={`validation-rule-${row.rule}`}>
                  <td>{row.rule}</td>
                  <td>{ruleSeverityLabel(row)}</td>
                  <td>{row.section ?? '—'}</td>
                  <td>{row.message}</td>
                  <td>{passed ? 'Pass' : 'Fail'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {splitRows.length > 0 ? (
          <section className="stack" data-gap="2" aria-labelledby="granularity-splits-heading">
            <h3 id="granularity-splits-heading">Granularity split proposals</h3>
            <ul className="stack" data-gap="2">
              {splitRows.map((row, index) => (
                <li key={`${row.rule}:${index}`} className="stripe" data-tone="warning">
                  <strong>{row.rule}</strong>
                  {row.severity !== undefined ? (
                    <p className="muted">Severity: {row.severity}</p>
                  ) : null}
                  {row.section !== undefined ? (
                    <p className="muted">Section: {row.section}</p>
                  ) : null}
                  <p>{row.message}</p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}
