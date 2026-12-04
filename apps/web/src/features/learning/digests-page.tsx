// SPDX-License-Identifier: Apache-2.0
/** Overnight, daily and weekly digests where every statement carries references. */

/* eslint-disable react-refresh/only-export-components -- pure helpers are exported for tests */

import { LEARNING_ROUTES, type DigestListResponse } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { useDigests } from '../../api/hooks/learning';
import { ReferenceChips, type ChipReference } from '../../components/ai/reference-chips';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { useWorkspacePath } from '../../lib/workspace-path';

type DigestKind = 'overnight' | 'daily' | 'weekly';
type DigestEntry = DigestListResponse['items'][number];

const DIGEST_KINDS: readonly { readonly value: DigestKind; readonly label: string }[] = [
  { value: 'overnight', label: 'Overnight' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
];

/** True when the learning route table declares a route that creates study items. */
export function declaresStudyItemCreate(): boolean {
  return LEARNING_ROUTES.some(
    (route) => route.method === 'POST' && (route.path as string) === '/study-items',
  );
}

function sectionTitle(key: string): string {
  const spaced = key.replace(/([A-Z])/g, ' $1').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Maps a digest reference string to the chip that opens the cited item. */
export function chipFor(ref: string): ChipReference {
  if (/@r[1-9][0-9]*$/.test(ref)) {
    return { kind: 'unit', ref, resolved: true };
  }
  const run = /^run:(.+)$/.exec(ref);
  if (run?.[1] !== undefined) {
    return { kind: 'run', id: run[1], resolved: true };
  }
  const pr = /^(.+)#(\d+)$/.exec(ref);
  if (pr?.[1] !== undefined && pr[2] !== undefined) {
    return { kind: 'pr', repo: pr[1], number: Number(pr[2]), id: ref, resolved: true };
  }
  return { kind: 'source', label: ref, sourceId: ref, resolved: true };
}

type DigestViewProps = {
  readonly entry: DigestEntry;
  readonly canResearch: boolean;
  readonly onOpen: (reference: ChipReference) => void;
  readonly researchPath: (summary: string) => string;
};

function DigestView({
  entry,
  canResearch,
  onOpen,
  researchPath,
}: DigestViewProps): React.JSX.Element {
  return (
    <Card as="article" heading={`${entry.period}`} data-testid={`digest-${entry.id}`}>
      <div className="stack" data-gap="4">
        {entry.sections.map((section) => (
          <section key={section.key} className="stack" data-gap="2" aria-label={section.key}>
            <h3>{sectionTitle(section.key)}</h3>
            {section.items.length === 0 ? <p className="muted">Nothing to report.</p> : null}
            <ul className="stack" data-gap="3">
              {section.items.map((item) => (
                <li key={`${item.ref}:${item.summary}`} className="stack" data-gap="1">
                  <p>{item.summary}</p>
                  <ReferenceChips references={[chipFor(item.ref)]} onOpen={onOpen} />
                  {canResearch ? (
                    <Link
                      data-testid="digest-research"
                      to={researchPath(item.summary)}
                      className="btn"
                      data-variant="ghost"
                      data-size="sm"
                    >
                      Research this
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Card>
  );
}

export function DigestsPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const navigate = useNavigate();
  const [kind, setKind] = useState<DigestKind>('overnight');
  const digests = useDigests(kind);
  const entries = useMemo(
    () => (digests.data?.pages ?? []).flatMap((page) => page.items),
    [digests.data],
  );
  const canResearch = declaresStudyItemCreate();

  const open = (reference: ChipReference): void => {
    if (reference.kind === 'source') {
      void navigate(workspacePath(`brain?source=${encodeURIComponent(reference.sourceId)}`));
    }
  };

  return (
    <div className="stack" data-gap="6" data-testid="digests-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Digests</h1>
        <div className="cluster" data-gap="2" role="group" aria-label="Digest kind">
          {DIGEST_KINDS.map((option) => (
            <Button
              key={option.value}
              size="sm"
              data-testid={`digests-kind-${option.value}`}
              aria-pressed={kind === option.value}
              onClick={() => {
                setKind(option.value);
              }}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </header>
      {digests.isError ? (
        <p role="alert" data-testid="digests-error">
          Digests could not be loaded.
        </p>
      ) : null}
      {!digests.isLoading && entries.length === 0 ? (
        <EmptyState
          title="No digests yet"
          description="Digests appear after the next Dream run."
          testId="digests-empty"
        />
      ) : null}
      {entries.map((entry) => (
        <DigestView
          key={entry.id}
          entry={entry}
          canResearch={canResearch}
          onOpen={open}
          researchPath={(summary) =>
            workspacePath(`learning?research=${encodeURIComponent(summary)}`)
          }
        />
      ))}
      {digests.hasNextPage === true ? (
        <Button
          size="sm"
          data-testid="digests-more"
          loading={digests.isFetchingNextPage}
          onClick={() => {
            void digests.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
    </div>
  );
}
