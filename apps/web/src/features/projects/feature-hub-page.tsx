// SPDX-License-Identifier: Apache-2.0
/** Feature hub: cited summary, artifact matrix, changelog, package recommendations and bulk export. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import type { FeatureHubResponse } from '@ambrosio/schemas';
import { useState } from 'react';
import { useParams } from 'react-router';

import { useArchiveProject, useExportPackages, useFeatureHub } from '../../api/hooks/projects-v2';
import { ReferenceChips, type ChipReference } from '../../components/ai/reference-chips';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { ProjectBrainBindingsCard } from './project-brain-bindings-card';

export const HUB_SUMMARY_WORD_LIMIT = 180;

type HubTab = {
  readonly key: 'tickets' | 'specs' | 'prs' | 'books' | 'packages' | 'brain';
  readonly label: string;
  readonly match: readonly string[];
};

const HUB_TABS: readonly HubTab[] = [
  { key: 'tickets', label: 'Tickets', match: ['ticket'] },
  { key: 'specs', label: 'Specs', match: ['spec'] },
  { key: 'prs', label: 'PRs with CI', match: ['pr', 'pull'] },
  { key: 'books', label: 'Books', match: ['book'] },
  { key: 'packages', label: 'Packages', match: ['package'] },
  { key: 'brain', label: 'Brain bindings', match: [] },
];

type HubRow = FeatureHubResponse['artifactMatrix'][number];

function rowsFor(tab: HubTab, rows: readonly HubRow[]): readonly HubRow[] {
  return rows.filter((row) => {
    const name = row.artifact.toLowerCase();
    return tab.match.some((prefix) => name.startsWith(prefix));
  });
}

/** Keeps at most the first 180 words so an over-long summary never renders in full. */
export function clampSummary(text: string): string {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  return words.length <= HUB_SUMMARY_WORD_LIMIT
    ? text.trim()
    : words.slice(0, HUB_SUMMARY_WORD_LIMIT).join(' ');
}

function headline(text: string): string {
  const first = /^[^.!?]*[.!?]?/.exec(text.trim());
  return first?.[0]?.trim() ?? '';
}

export type SummaryClaim = {
  readonly text: string;
  readonly citations: readonly string[];
};

/**
 * Splits the summary into sentences and attaches the citations each sentence names inline. When no
 * sentence names a citation, the whole summary is one claim carrying every citation.
 */
export function summaryClaims(text: string, citations: readonly string[]): readonly SummaryClaim[] {
  const sentences = text.match(/[^.!?]+[.!?]*/g)?.map((sentence) => sentence.trim()) ?? [];
  const claims = sentences
    .filter((sentence) => sentence.length > 0)
    .map((sentence) => ({
      text: sentence,
      citations: citations.filter((ref) => sentence.includes(ref)),
    }));
  if (claims.every((claim) => claim.citations.length === 0)) {
    return [{ text, citations }];
  }
  return claims;
}

function chipsFor(citations: readonly string[]): readonly ChipReference[] {
  return citations.map((ref) => ({ kind: 'unit', ref, resolved: true }));
}

function stateTone(state: HubRow['state']): 'success' | 'danger' | 'warning' {
  switch (state) {
    case 'present':
      return 'success';
    case 'missing':
      return 'danger';
    case 'stale':
      return 'warning';
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function FeatureHubPage(): React.JSX.Element {
  const params = useParams();
  const projectSlug = params['projectSlug'];
  const hub = useFeatureHub(projectSlug);
  const exportPackages = useExportPackages();
  const archive = useArchiveProject();
  const [level, setLevel] = useState<0 | 1 | 2>(0);
  const [tab, setTab] = useState<HubTab['key']>('tickets');
  const [message, setMessage] = useState<string | undefined>();

  if (projectSlug === undefined) {
    return <EmptyState title="No project selected" testId="feature-hub" />;
  }
  if (hub.isLoading) {
    return (
      <div data-testid="feature-hub" aria-label="Loading feature hub">
        <Skeleton />
      </div>
    );
  }
  if (hub.isError || hub.data === undefined) {
    return (
      <div data-testid="feature-hub" role="alert">
        The feature hub could not be loaded.
      </div>
    );
  }

  const data = hub.data;
  const summaryText = clampSummary(data.summary.text);
  const claims = summaryClaims(summaryText, data.summary.citations);

  const runExport = async (): Promise<void> => {
    setMessage(undefined);
    try {
      await exportPackages.mutateAsync(`feature:${projectSlug}`);
      setMessage(`Exported packages tagged feature:${projectSlug}.`);
    } catch {
      setMessage('The packages could not be exported.');
    }
  };

  return (
    <div className="stack" data-gap="4" data-testid="feature-hub">
      <h1>Feature hub: {projectSlug}</h1>
      <p data-testid="hub-headline">{headline(summaryText)}</p>
      <div className="cluster" data-gap="2">
        <Button
          size="sm"
          data-testid="hub-level-1"
          onClick={() => {
            setLevel(level === 0 ? 1 : level);
          }}
        >
          Summary
        </Button>
        <Button
          size="sm"
          data-testid="hub-level-2"
          onClick={() => {
            setLevel(2);
          }}
        >
          Artifact matrix
        </Button>
      </div>
      {level >= 1 ? (
        <Card heading="Summary" data-testid="hub-summary">
          {claims.map((claim, index) => (
            <div key={`${index}-${claim.text}`} data-testid={`hub-claim-${index}`}>
              <p>{claim.text}</p>
              {claim.citations.length > 0 ? (
                <ReferenceChips
                  references={chipsFor(claim.citations)}
                  onOpen={(reference) => {
                    setMessage(
                      reference.kind === 'unit'
                        ? `Reference ${reference.ref} selected.`
                        : undefined,
                    );
                  }}
                />
              ) : (
                <Badge tone="warning" data-testid="hub-uncited">
                  uncited
                </Badge>
              )}
            </div>
          ))}
        </Card>
      ) : null}
      {level >= 2 ? (
        <>
          <Tabs
            value={tab}
            onValueChange={(value) => {
              setTab(HUB_TABS.find((candidate) => candidate.key === value)?.key ?? 'tickets');
            }}
          >
            <TabsList aria-label="Artifacts">
              {HUB_TABS.map((entry) => (
                <TabsTrigger key={entry.key} value={entry.key} testId={`hub-tab-${entry.key}`}>
                  {entry.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {HUB_TABS.map((entry) => (
              <TabsContent key={entry.key} value={entry.key}>
                {entry.key === 'brain' ? (
                  <ProjectBrainBindingsCard projectSlug={projectSlug} />
                ) : (
                  <ul className="stack" data-gap="1" data-testid={`hub-rows-${entry.key}`}>
                    {rowsFor(entry, data.artifactMatrix).map((row) => (
                      <li key={`${row.artifact}-${row.ref ?? ''}`} className="cluster" data-gap="2">
                        <span>{row.artifact}</span>
                        <Badge tone={stateTone(row.state)}>{row.state}</Badge>
                        {row.ref !== null ? <code>{row.ref}</code> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </TabsContent>
            ))}
          </Tabs>
        </>
      ) : null}
      <Card heading="Changelog" data-testid="hub-changelog">
        <ul className="stack" data-gap="1">
          {data.changelog.map((entry) => (
            <li key={`${entry.at}-${entry.ref}`}>
              <time dateTime={entry.at}>{entry.at}</time> {entry.text} <code>{entry.ref}</code>
            </li>
          ))}
        </ul>
      </Card>
      <Card heading="Recommended agents" data-testid="hub-recommendations">
        <ul className="stack" data-gap="1">
          {data.packageRecommendations.map((entry) => (
            <li key={`${entry.repoSlug}-${entry.packageKey}`}>
              <strong>{entry.repoSlug}</strong> / <code>{entry.packageKey}</code>: {entry.reason}
            </li>
          ))}
        </ul>
      </Card>
      <div className="cluster" data-gap="2">
        <Button
          data-testid="hub-export"
          loading={exportPackages.isPending}
          onClick={() => {
            void runExport();
          }}
        >
          Export feature packages
        </Button>
        <Button
          data-testid="hub-archive"
          loading={archive.isPending}
          onClick={() => {
            archive.mutate(projectSlug);
          }}
        >
          Archive project
        </Button>
      </div>
      {message !== undefined ? (
        <p role="status" data-testid="hub-message">
          {message}
        </p>
      ) : null}
    </div>
  );
}
