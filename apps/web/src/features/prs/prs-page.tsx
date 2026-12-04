// SPDX-License-Identifier: Apache-2.0
/** PR inbox with four tabs, keyboard selection and an explicit colleague review start. */

import type { ColleagueReviewBrief, PrSnapshot } from '@ambrosio/schemas';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';

import { useCreateExternalReview, usePrGraph, usePrs } from '../../api/hooks/reviews';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { COPY } from '../../lib/copy';
import { formatRelative } from '../../lib/format';
import {
  DEFAULT_BINDINGS,
  createShortcutHandler,
  type ShortcutBindings,
} from '../../lib/shortcuts';
import { flattenPages, blockingReason, prExternalKey } from '../today/today-derivations';
import {
  PR_TABS,
  ciStateLabel,
  classifyPrs,
  prRef,
  prRowKey,
  prTabLabel,
  stackRefs,
  type PrTab,
} from './pr-derivations';

const PR_LIST_LIMIT = 100;

function defaultColleagueBrief(): ColleagueReviewBrief {
  return { focus: [], depth: 'standard', tone: 'neutral', commentBudget: 10, execution: 'off' };
}

function isTab(value: string): value is PrTab {
  return (PR_TABS as readonly string[]).includes(value);
}

type PrRowProps = {
  readonly snapshot: PrSnapshot;
  readonly tab: PrTab;
  readonly selected: boolean;
  readonly now: Date;
  readonly reviewPending: boolean;
  readonly onOpen: (snapshot: PrSnapshot) => void;
  readonly onSelect: (snapshot: PrSnapshot) => void;
  readonly onStartColleagueReview: (snapshot: PrSnapshot) => void;
};

function PrRow({
  snapshot,
  tab,
  selected,
  now,
  reviewPending,
  onOpen,
  onSelect,
  onStartColleagueReview,
}: PrRowProps): React.JSX.Element {
  const key = prRowKey(snapshot);
  const externalKey = prExternalKey(snapshot);
  const blocked = blockingReason(snapshot);
  return (
    <li
      data-testid={`pr-row-${key}`}
      data-selected={selected ? 'true' : 'false'}
      aria-current={selected ? 'true' : undefined}
      className="stack"
      data-gap="1"
      onClick={() => {
        onSelect(snapshot);
      }}
    >
      <div className="cluster" data-gap="2" data-wrap="true">
        <strong>{prRef(snapshot)}</strong>
        {externalKey !== undefined ? <Badge>{externalKey}</Badge> : null}
        <span>{snapshot.pr.title}</span>
        {snapshot.pr.authoredByAgent ? <Badge tone="accent">agent PR</Badge> : null}
      </div>
      <div className="cluster muted" data-gap="2" data-wrap="true">
        <span>opened {formatRelative(snapshot.pr.createdAt, now)}</span>
        <span>{ciStateLabel(snapshot.pr.ci.state)}</span>
        {blocked !== undefined ? <span>blocking: {blocked}</span> : <span>not blocked</span>}
        {tab === 'colleagues' ? (
          <Button
            type="button"
            size="sm"
            data-testid={`pr-colleague-review-${key}`}
            loading={reviewPending}
            onClick={() => {
              onStartColleagueReview(snapshot);
            }}
          >
            Review
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid={`pr-open-${key}`}
            onClick={() => {
              onOpen(snapshot);
            }}
          >
            Open cockpit
          </Button>
        )}
      </div>
    </li>
  );
}

/** Renders the PR inbox. */
export function PrsPage(): React.JSX.Element {
  const navigate = useNavigate();
  const prsQuery = usePrs({ limit: PR_LIST_LIMIT });
  const graphQuery = usePrGraph();
  const createExternalReview = useCreateExternalReview();
  const [tab, setTab] = useState<PrTab>('mine');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const now = useMemo(() => new Date(), []);

  const tabs = useMemo(
    () => classifyPrs(flattenPages(prsQuery.data), stackRefs(graphQuery.data)),
    [prsQuery.data, graphQuery.data],
  );
  const visible = tabs[tab];
  const selectedIndex = visible.findIndex((snapshot) => prRowKey(snapshot) === selectedKey);

  const openCockpit = useCallback(
    (snapshot: PrSnapshot): void => {
      void navigate(`/prs/${snapshot.pr.number}/review`);
    },
    [navigate],
  );

  const move = useCallback(
    (delta: number): void => {
      if (visible.length === 0) {
        return;
      }
      const base = selectedIndex < 0 ? (delta > 0 ? -1 : visible.length) : selectedIndex;
      const next = Math.min(visible.length - 1, Math.max(0, base + delta));
      const target = visible[next];
      if (target !== undefined) {
        setSelectedKey(prRowKey(target));
      }
    },
    [selectedIndex, visible],
  );

  useEffect(() => {
    const bindings: ShortcutBindings = { ...DEFAULT_BINDINGS };
    const handler = createShortcutHandler(bindings, {
      'list.next': () => {
        move(1);
      },
      'list.previous': () => {
        move(-1);
      },
      'list.open': () => {
        const current = visible[selectedIndex];
        if (current !== undefined) {
          openCockpit(current);
        }
      },
    });
    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
    };
  }, [move, openCockpit, selectedIndex, visible]);

  const startColleagueReview = useCallback(
    (snapshot: PrSnapshot): void => {
      setStartError(null);
      createExternalReview.mutate(
        {
          repo: snapshot.pr.repo,
          number: snapshot.pr.number,
          brief: defaultColleagueBrief(),
        },
        {
          onSuccess: (review) => {
            void navigate(`/colleague-reviews/${review.id}`);
          },
          onError: (error) => {
            setStartError(error.title);
          },
        },
      );
    },
    [createExternalReview, navigate],
  );

  return (
    <div className="stack" data-gap="4" data-testid="prs-page">
      <h1>Pull requests</h1>
      {prsQuery.isLoading ? <Skeleton lines={4} /> : null}
      {prsQuery.isError ? (
        <div role="alert" className="stack" data-gap="2">
          <p>{prsQuery.error.title}</p>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              void prsQuery.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {startError !== null ? <p role="alert">{startError}</p> : null}
      {!prsQuery.isLoading && !prsQuery.isError ? (
        <Tabs
          value={tab}
          onValueChange={(value) => {
            if (isTab(value)) {
              setTab(value);
              setSelectedKey(null);
            }
          }}
        >
          <TabsList aria-label="PR inbox tabs">
            {PR_TABS.map((key) => (
              <TabsTrigger key={key} value={key} testId={`prs-tab-${key}`}>
                {prTabLabel(key)} ({tabs[key].length})
              </TabsTrigger>
            ))}
          </TabsList>
          {PR_TABS.map((key) => (
            <TabsContent key={key} value={key}>
              {tabs[key].length === 0 ? (
                <EmptyState
                  title="Nothing here"
                  description={
                    key === 'colleagues'
                      ? 'Pull requests where you are a requested reviewer appear here once the server reports that relationship.'
                      : COPY.empty.prs
                  }
                />
              ) : (
                <ul
                  className="stack"
                  data-gap="3"
                  tabIndex={0}
                  aria-label={`${prTabLabel(key)} pull requests. Use j and k to move, Enter to open.`}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.target !== event.currentTarget) {
                      return;
                    }
                    const current = visible[selectedIndex];
                    if (current !== undefined) {
                      openCockpit(current);
                    }
                  }}
                >
                  {tabs[key].map((snapshot) => (
                    <PrRow
                      key={prRowKey(snapshot)}
                      snapshot={snapshot}
                      tab={key}
                      selected={prRowKey(snapshot) === selectedKey}
                      now={now}
                      reviewPending={createExternalReview.isPending}
                      onOpen={openCockpit}
                      onSelect={(row) => {
                        setSelectedKey(prRowKey(row));
                      }}
                      onStartColleagueReview={startColleagueReview}
                    />
                  ))}
                </ul>
              )}
            </TabsContent>
          ))}
        </Tabs>
      ) : null}
    </div>
  );
}
