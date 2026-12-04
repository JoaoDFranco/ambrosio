// SPDX-License-Identifier: Apache-2.0
/** Cited intake dossier with an uncited-statement guard and the spec confirmation control. */

/* eslint-disable react-refresh/only-export-components -- statement helpers are shared with the intake page */

import type { IntakeDossier } from '@ambrosio/schemas';

import { Markdown } from '../../components/ai/markdown';
import { ReferenceChips, type ChipReference } from '../../components/ai/reference-chips';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';

export type DossierStatement = {
  readonly key: string;
  readonly section: string;
  readonly text: string;
  readonly sources: readonly string[];
};

export type DossierViewProps = {
  readonly dossier: IntakeDossier | null;
  readonly stale: boolean;
  readonly openBlockingQuestions: number;
  readonly confirming: boolean;
  readonly onConfirm: () => void;
};

function isCriteriaList(
  value: IntakeDossier['spec']['sections'][string],
): value is Extract<IntakeDossier['spec']['sections'][string], readonly unknown[]> {
  return Array.isArray(value);
}

/** Flattens every statement the dossier makes, in display order, so each can be checked for citations. */
export function collectDossierStatements(dossier: IntakeDossier): readonly DossierStatement[] {
  const statements: DossierStatement[] = [];
  for (const [name, value] of Object.entries(dossier.spec.sections)) {
    if (isCriteriaList(value)) {
      for (const criterion of value) {
        statements.push({
          key: `spec:${name}:${criterion.id}`,
          section: name,
          text: criterion.text,
          sources: criterion.sources,
        });
      }
    } else {
      statements.push({
        key: `spec:${name}`,
        section: name,
        text: value.text,
        sources: value.sources,
      });
    }
  }
  for (const fact of dossier.facts) {
    statements.push({
      key: `fact:${fact.id}`,
      section: 'facts',
      text: fact.claim,
      sources: fact.sources,
    });
  }
  return statements;
}

export function countUncitedStatements(dossier: IntakeDossier): number {
  return collectDossierStatements(dossier).filter((statement) => statement.sources.length === 0)
    .length;
}

function chipsFor(sources: readonly string[]): readonly ChipReference[] {
  return sources.map((source) => ({
    kind: 'source' as const,
    label: source,
    sourceId: source,
    resolved: true,
  }));
}

export function DossierView({
  dossier,
  stale,
  openBlockingQuestions,
  confirming,
  onConfirm,
}: DossierViewProps): React.JSX.Element {
  if (dossier === null) {
    return (
      <section className="stack" data-gap="3" data-testid="intake-dossier" aria-label="Dossier">
        <h3>Dossier</h3>
        <p className="muted">The dossier is still being assembled.</p>
      </section>
    );
  }

  const statements = collectDossierStatements(dossier);
  const uncited = statements.filter((statement) => statement.sources.length === 0);
  let uncitedIndex = 0;

  const blockers: string[] = [];
  if (openBlockingQuestions > 0) {
    blockers.push(
      `${openBlockingQuestions} blocking question${openBlockingQuestions === 1 ? ' is' : 's are'} open`,
    );
  }
  if (uncited.length > 0) {
    blockers.push(
      `${uncited.length} statement${uncited.length === 1 ? ' has' : 's have'} no source`,
    );
  }
  if (stale) {
    blockers.push('the dossier is stale');
  }
  const confirmDisabled = blockers.length > 0 || confirming;

  return (
    <section className="stack" data-gap="3" data-testid="intake-dossier" aria-label="Dossier">
      <h3>Dossier</h3>
      {stale ? (
        <p
          role="alert"
          className="work-banner"
          data-tone="warning"
          data-testid="dossier-stale-banner"
        >
          The ticket or code changed since this dossier was built. Refresh intake before confirming.
        </p>
      ) : null}
      <ul className="stack work-list" data-gap="3">
        {statements.map((statement) => {
          const isUncited = statement.sources.length === 0;
          const index = isUncited ? uncitedIndex++ : -1;
          return (
            <li key={statement.key} className="stack" data-gap="1">
              <span className="muted">{statement.section}</span>
              <Markdown source={statement.text} />
              {isUncited ? (
                <Badge tone="warning" data-testid={`dossier-uncited-${index}`}>
                  uncited
                </Badge>
              ) : (
                <ReferenceChips references={chipsFor(statement.sources)} onOpen={() => undefined} />
              )}
            </li>
          );
        })}
      </ul>
      {dossier.conflicts.length > 0 ? (
        <div className="stack" data-gap="1">
          <h4>Conflicts</h4>
          <ul>
            {dossier.conflicts.map((conflict) => (
              <li key={conflict.id}>
                {conflict.about} ({conflict.status})
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {dossier.assumptions.length > 0 ? (
        <div className="stack" data-gap="1">
          <h4>Assumptions</h4>
          <ul>
            {dossier.assumptions.map((assumption) => (
              <li key={assumption.id}>{assumption.text}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="stack" data-gap="2">
        <Button
          variant="primary"
          disabled={confirmDisabled}
          data-testid="intake-confirm"
          onClick={onConfirm}
        >
          Confirm spec
        </Button>
        {blockers.length > 0 ? (
          <p className="muted" data-testid="intake-confirm-blockers">
            Confirmation is blocked: {blockers.join('; ')}.
          </p>
        ) : null}
      </div>
    </section>
  );
}
