// SPDX-License-Identifier: Apache-2.0
/** Acceptance-criteria matrix: one row per criterion with its mapping status and evidence lines. */

import { assertNever } from '@ambrosio/kernel';

import { Badge, type BadgeTone } from '../../components/ui/badge';

export type AcStatus = 'mapped' | 'partial' | 'unmapped';

export type AcEvidence = {
  readonly path: string;
  readonly line: number;
};

export type AcRow = {
  readonly id: string;
  readonly criterion: string;
  readonly status: AcStatus;
  readonly evidence: readonly AcEvidence[];
};

export type AcMatrixProps = {
  readonly rows: readonly AcRow[];
  readonly onOpenEvidence?: (evidence: AcEvidence) => void;
};

function statusLabel(status: AcStatus): string {
  switch (status) {
    case 'mapped':
      return 'Mapped';
    case 'partial':
      return 'Partly mapped';
    case 'unmapped':
      return 'Not mapped';
    default:
      return assertNever(status);
  }
}

function statusTone(status: AcStatus): BadgeTone {
  switch (status) {
    case 'mapped':
      return 'success';
    case 'partial':
      return 'warning';
    case 'unmapped':
      return 'danger';
    default:
      return assertNever(status);
  }
}

export function AcMatrix({ rows, onOpenEvidence }: AcMatrixProps): React.JSX.Element {
  return (
    <section
      className="stack"
      data-gap="2"
      data-testid="review-ac-matrix"
      aria-label="Acceptance criteria"
    >
      <h3>Acceptance criteria</h3>
      {rows.length === 0 ? (
        <p className="muted">No acceptance criteria were reported for this review.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Criterion</th>
              <th scope="col">Status</th>
              <th scope="col">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} data-testid={`ac-row-${row.id}`} data-status={row.status}>
                <td>
                  <blockquote>{row.criterion}</blockquote>
                </td>
                <td>
                  <Badge tone={statusTone(row.status)}>{statusLabel(row.status)}</Badge>
                </td>
                <td>
                  {row.evidence.length === 0 ? (
                    <span className="muted">none</span>
                  ) : (
                    <ul className="cluster" data-gap="2" data-wrap="true">
                      {row.evidence.map((item) => (
                        <li key={`${item.path}:${item.line}`}>
                          <button
                            type="button"
                            className="link-button"
                            onClick={() => {
                              onOpenEvidence?.(item);
                            }}
                          >
                            {item.path}:{item.line}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
