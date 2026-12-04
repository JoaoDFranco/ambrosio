// SPDX-License-Identifier: Apache-2.0
/** Review findings grouped by severity, each with its rule source, evidence and verdict buttons. */

import { assertNever } from '@ambrosio/kernel';
import type { FindingSeverity, HumanVerdict, ReviewFinding } from '@ambrosio/schemas';

import { ReferenceChips, type ChipReference } from '../../components/ai/reference-chips';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { FINDING_GROUPS, findingId } from './pr-derivations';

const VERDICT_OPTIONS = [
  'accepted',
  'false_positive',
  'pre_existing',
  'handled_in_stack',
] as const satisfies readonly HumanVerdict[];

export type FindingsListProps = {
  readonly findings: readonly ReviewFinding[];
  readonly stale: boolean;
  readonly pendingFindingId?: string;
  readonly onVerdict: (finding: ReviewFinding, verdict: HumanVerdict) => void;
  readonly onSelect?: (finding: ReviewFinding) => void;
};

function severityGroupLabel(severity: FindingSeverity): string {
  switch (severity) {
    case 'important':
      return 'Important';
    case 'nit':
      return 'Nit';
    case 'pre_existing':
      return 'Pre-existing';
    default:
      return assertNever(severity);
  }
}

function verdictLabel(verdict: HumanVerdict): string {
  switch (verdict) {
    case 'accepted':
      return 'Accept';
    case 'false_positive':
      return 'False positive';
    case 'pre_existing':
      return 'Pre-existing';
    case 'handled_in_stack':
      return 'Handled in stack';
    default:
      return assertNever(verdict);
  }
}

function evidenceChips(finding: ReviewFinding): readonly ChipReference[] {
  return finding.references.map((reference) => ({
    kind: 'event',
    id: reference.ref,
    label: `${reference.kind}: ${reference.ref}`,
    resolved: false,
  }));
}

type FindingItemProps = {
  readonly finding: ReviewFinding;
  readonly stale: boolean;
  readonly pending: boolean;
  readonly onVerdict: FindingsListProps['onVerdict'];
  readonly onSelect?: FindingsListProps['onSelect'];
};

function FindingItem({
  finding,
  stale,
  pending,
  onVerdict,
  onSelect,
}: FindingItemProps): React.JSX.Element {
  const id = findingId(finding);
  const { path, startLine } = finding.location;
  const isStale = stale || finding.status === 'stale';
  return (
    <li
      className="stack"
      data-gap="2"
      data-testid={`finding-${id}`}
      data-stale={isStale ? 'true' : 'false'}
    >
      <div className="cluster" data-gap="2" data-wrap="true">
        <button
          type="button"
          className="link-button"
          onClick={() => {
            onSelect?.(finding);
          }}
        >
          {path}:{startLine}
        </button>
        <Badge>{`${finding.dimension} / ${finding.class}`}</Badge>
        {isStale ? <Badge tone="warning">stale</Badge> : null}
        {finding.humanVerdict !== null ? (
          <Badge tone="info">{verdictLabel(finding.humanVerdict)}</Badge>
        ) : null}
      </div>
      <blockquote>{finding.claim}</blockquote>
      <blockquote className="muted">{finding.scenario}</blockquote>
      {finding.references.length > 0 ? (
        <ReferenceChips references={evidenceChips(finding)} onOpen={() => undefined} />
      ) : null}
      <div className="cluster" data-gap="2" data-wrap="true" role="group" aria-label="Verdict">
        {VERDICT_OPTIONS.map((verdict) => (
          <Button
            key={verdict}
            type="button"
            size="sm"
            variant={finding.humanVerdict === verdict ? 'primary' : 'secondary'}
            aria-pressed={finding.humanVerdict === verdict}
            data-testid={`finding-${id}-verdict-${verdict}`}
            disabled={isStale || pending}
            onClick={() => {
              onVerdict(finding, verdict);
            }}
          >
            {verdictLabel(verdict)}
          </Button>
        ))}
      </div>
    </li>
  );
}

export function FindingsList({
  findings,
  stale,
  pendingFindingId,
  onVerdict,
  onSelect,
}: FindingsListProps): React.JSX.Element {
  return (
    <section className="stack" data-gap="4" data-testid="review-findings" aria-label="Findings">
      {FINDING_GROUPS.map((group) => {
        const items = findings.filter(
          (finding) => finding.severity === group && finding.status !== 'dropped',
        );
        return (
          <div key={group} className="stack" data-gap="2" data-testid={`findings-group-${group}`}>
            <h3>
              {severityGroupLabel(group)} ({items.length})
            </h3>
            {items.length === 0 ? (
              <p className="muted">No {severityGroupLabel(group).toLowerCase()} findings.</p>
            ) : (
              <ul className="stack" data-gap="3">
                {items.map((finding) => (
                  <FindingItem
                    key={findingId(finding)}
                    finding={finding}
                    stale={stale}
                    pending={pendingFindingId === findingId(finding)}
                    onVerdict={onVerdict}
                    onSelect={onSelect}
                  />
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );
}
