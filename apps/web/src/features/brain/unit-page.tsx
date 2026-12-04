// SPDX-License-Identifier: Apache-2.0
/** Unit detail: statement, evidence grouped by origin, uses and history. */

import { Link, useParams } from 'react-router';

import { useUnit, useUnitHistory, useUseLedger } from '../../api/hooks/knowledge';
import { Markdown } from '../../components/ai/markdown';
import { Badge } from '../../components/ui/badge';
import { Skeleton } from '../../components/ui/skeleton';
import { useWorkspacePath } from '../../lib/workspace-path';
import { groupEvidenceByOrigin, readUnitMeta } from './knowledge-fields';

function bodyText(body: Readonly<Record<string, unknown>>): string | undefined {
  const text = body['markdown'] ?? body['text'];
  return typeof text === 'string' && text.length > 0 ? text : undefined;
}

export function UnitPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const params = useParams();
  const key = params['key'];
  const unitQuery = useUnit(key);
  const historyQuery = useUnitHistory(key);
  const usesQuery = useUseLedger(key);

  if (unitQuery.isLoading) {
    return (
      <div data-testid="unit-page" aria-label="Loading unit">
        <Skeleton />
      </div>
    );
  }
  if (unitQuery.isError || unitQuery.data === undefined) {
    return (
      <div data-testid="unit-page" role="alert">
        This unit could not be loaded.
      </div>
    );
  }

  const unit = unitQuery.data.unit;
  const meta = readUnitMeta(unit);
  const restricted = meta.restricted;
  const groups = restricted ? [] : groupEvidenceByOrigin(unit);
  const text = restricted ? undefined : bodyText(unit.body);
  const uses = restricted ? [] : (usesQuery.data?.items ?? []);
  const revisions = historyQuery.data?.revisions ?? [];

  return (
    <article className="stack" data-gap="6" data-testid="unit-page">
      <header className="stack" data-gap="2">
        <h1 className="mono">{unit.key}</h1>
        <div className="cluster" data-gap="2">
          <Badge tone="neutral" data-testid="unit-revision">{`revision ${unit.rev}`}</Badge>
          {meta.tier !== undefined ? (
            <Badge tone="accent" data-testid="unit-tier">
              {meta.tier}
            </Badge>
          ) : null}
          <Badge tone={restricted ? 'danger' : 'neutral'} data-testid="unit-classification">
            {meta.classification}
          </Badge>
          <Badge tone={meta.locked ? 'warning' : 'neutral'} data-testid="unit-lock">
            {meta.locked ? 'locked' : 'unlocked'}
          </Badge>
          {meta.mountScope !== undefined ? (
            <Badge tone="info">{`[BRAIN: ${meta.mountScope}]`}</Badge>
          ) : null}
          {meta.upstreamSupportWithdrawn ? (
            <Badge tone="danger" data-testid="unit-badge-withdrawn">
              upstream support withdrawn
            </Badge>
          ) : null}
          {meta.changedSinceCheck ? (
            <Badge tone="warning" data-testid="unit-badge-changed">
              changed since check
            </Badge>
          ) : null}
        </div>
        {meta.locked ? (
          <p className="muted" data-testid="unit-locked-note">
            This unit is locked. Machine suggestions appear only as questions or counter-evidence.
          </p>
        ) : (
          <Link to={workspacePath('brain/proposals')} data-testid="unit-edit">
            Edit through a proposal
          </Link>
        )}
      </header>

      {restricted ? (
        <p className="muted" data-testid="unit-restricted">
          restricted
        </p>
      ) : (
        <section className="stack" data-gap="2" data-testid="unit-statement">
          <Markdown source={unit.statement} />
          {text !== undefined ? <Markdown source={text} /> : null}
        </section>
      )}

      <section className="stack" data-gap="3" data-testid="unit-evidence" aria-label="Evidence">
        <h2>Evidence</h2>
        {groups.length === 0 ? (
          <p className="muted">No evidence recorded.</p>
        ) : (
          groups.map((group) => (
            <div
              key={group.originKey}
              className="stack"
              data-gap="2"
              data-testid={`unit-origin-${group.originKey}`}
            >
              <div className="cluster" data-gap="2">
                <Badge tone="neutral">{group.originKey}</Badge>
                <span className="muted">{`${group.items.length} ${group.items.length === 1 ? 'copy' : 'copies'}, counts once`}</span>
              </div>
              <ul className="stack" data-gap="1">
                {group.items.map((item, index) => (
                  <li key={`${item.source}-${index}`} className="cluster" data-gap="2">
                    <span className="mono">{item.source}</span>
                    <Badge tone="neutral">{item.stance}</Badge>
                    {item.authorityClass !== undefined ? (
                      <Badge tone="info">{item.authorityClass}</Badge>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </section>

      <section className="stack" data-gap="2" data-testid="unit-uses" aria-label="Uses">
        <h2>Uses</h2>
        <p className="muted">Outcome checks that used this unit. They are uses, not evidence.</p>
        {uses.length === 0 ? (
          <p className="muted">No uses recorded.</p>
        ) : (
          <ul className="stack" data-gap="1">
            {uses.map((entry) => (
              <li key={`${entry.runId}-${entry.recordedAt}`} className="cluster" data-gap="2">
                <Badge tone={entry.passed ? 'success' : 'danger'}>
                  {entry.passed ? 'passed' : 'failed'}
                </Badge>
                <span>{entry.checkKind}</span>
                <span className="muted">{entry.recordedAt}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="stack" data-gap="2" data-testid="unit-history" aria-label="History">
        <h2>History</h2>
        {revisions.length === 0 ? (
          <p className="muted">No earlier revisions.</p>
        ) : (
          <ol className="stack" data-gap="1">
            {revisions.map((revision) => (
              <li key={revision.ref}>
                <span className="mono">{revision.ref}</span>{' '}
                <span className="muted">{revision.at}</span>
                {restricted ? null : <> {revision.summary}</>}
              </li>
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}
