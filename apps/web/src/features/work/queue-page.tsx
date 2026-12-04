// SPDX-License-Identifier: Apache-2.0
/** Kanban queue of work items with capacity limits and intake entry points. */

import type { WorkItemResponse } from '@ambrosio/schemas';
import { PAGE_LIMIT_MAX, settingDefault } from '@ambrosio/schemas';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { useSettings } from '../../api/hooks/platform';
import { usePrs } from '../../api/hooks/reviews';
import { useRuns, useStartIntake, useWorkItems } from '../../api/hooks/work';
import { isApiError } from '../../api/errors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { COPY } from '../../lib/copy';

import {
  agentPrsAwaitingReview,
  flattenPages,
  isAtCapacity,
  reviewCapacityLimit,
  runningRuns,
} from '../today/today-derivations';

import { CapacityBar } from './queue-capacity-bar';
import {
  columnLabel,
  groupByStatus,
  intakeSubstateLabel,
  originBadgeTone,
  QUEUE_COLUMN_ORDER,
  readinessSummary,
  runningRunCounts,
  settingNumber,
  workCardStripeTone,
  workItemOpenPath,
  workflowCaption,
  type QueueColumnStatus,
} from './queue-derivations';

export { QUEUE_COLUMN_ORDER };
export type { QueueColumnStatus } from './queue-derivations';

type WorkCardProps = {
  readonly item: WorkItemResponse;
  readonly showReviewHold: boolean;
  readonly showReviewCapacityUnknown: boolean;
  readonly onImplement: (id: string) => void;
  readonly implementBlocked: boolean;
  readonly implementStarting: boolean;
  readonly onFocusRequest: (id: string) => void;
  readonly onOpen: (item: WorkItemResponse) => void;
  readonly onArrow: (direction: 1 | -1) => void;
  readonly tabIndex: number;
  readonly cardRef: (element: HTMLElement | null) => void;
};

function WorkCard({
  item,
  showReviewHold,
  showReviewCapacityUnknown,
  onImplement,
  implementBlocked,
  implementStarting,
  onFocusRequest,
  onOpen,
  onArrow,
  tabIndex,
  cardRef,
}: WorkCardProps): React.JSX.Element {
  const externalLabel = item.ticketKey ?? 'local';
  const showImplement = item.status === 'inbox' || item.status === 'ready';
  const openPath = workItemOpenPath(item);

  return (
    <article
      ref={cardRef}
      data-testid={`work-card-${item.id}`}
      className="stripe work-card"
      data-tone={workCardStripeTone(item)}
      tabIndex={tabIndex}
      onFocus={() => {
        onFocusRequest(item.id);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          if (openPath !== null) {
            onOpen(item);
            return;
          }
          if (showImplement) {
            const card = event.currentTarget;
            requestAnimationFrame(() => {
              const button = card.querySelector<HTMLButtonElement>(
                `[data-testid="implement-button-${item.id}"]`,
              );
              button?.focus();
            });
          }
          return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
          event.preventDefault();
          onArrow(1);
          return;
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
          event.preventDefault();
          onArrow(-1);
        }
      }}
    >
      <header className="cluster" data-gap="2">
        <span className="muted work-card-key">{externalLabel}</span>
        <Badge data-testid="origin-badge" tone={originBadgeTone(item.origin)}>
          {item.origin}
        </Badge>
      </header>
      <h3>{item.title}</h3>
      <dl className="work-card-meta stack" data-gap="1">
        <div>
          <dt className="muted">Flavour</dt>
          <dd>{item.flavourKey ?? '—'}</dd>
        </div>
        <div>
          <dt className="muted">Repo</dt>
          <dd>{item.repo ?? '—'}</dd>
        </div>
        <div>
          <dt className="muted">Priority</dt>
          <dd>{item.priority ?? '—'}</dd>
        </div>
        <div>
          <dt className="muted">Readiness</dt>
          <dd data-testid="readiness-report">{readinessSummary(item)}</dd>
        </div>
        <div>
          <dt className="muted">Workflow</dt>
          <dd>{workflowCaption(item)}</dd>
        </div>
      </dl>
      {item.status === 'intake' ? (
        <p className="muted">
          Intake:{' '}
          {item.intakeSubstate !== undefined
            ? intakeSubstateLabel(item.intakeSubstate)
            : 'sub-state unknown'}
        </p>
      ) : null}
      {showReviewHold ? (
        <p role="status" className="stripe" data-tone="warning">
          new implementation runs held: review capacity
        </p>
      ) : null}
      {showReviewCapacityUnknown ? (
        <p role="status" className="muted">
          review capacity: unknown
        </p>
      ) : null}
      {showImplement ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid={`implement-button-${item.id}`}
          disabled={implementBlocked}
          onClick={() => {
            onImplement(item.id);
          }}
        >
          {implementStarting ? 'Starting…' : 'Implement'}
        </Button>
      ) : null}
    </article>
  );
}

type QueueColumnProps = {
  readonly status: QueueColumnStatus;
  readonly items: readonly WorkItemResponse[];
  readonly showReviewHold: boolean;
  readonly showReviewCapacityUnknown: boolean;
  readonly onImplement: (id: string) => void;
  readonly implementBlocked: boolean;
  readonly implementPendingId: string | null;
  readonly effectiveFocusId: string | null;
  readonly onFocusRequest: (id: string) => void;
  readonly onOpen: (item: WorkItemResponse) => void;
  readonly onArrow: (direction: 1 | -1) => void;
  readonly registerCardRef: (id: string, element: HTMLElement | null) => void;
};

function QueueColumn({
  status,
  items,
  showReviewHold,
  showReviewCapacityUnknown,
  onImplement,
  implementBlocked,
  implementPendingId,
  effectiveFocusId,
  onFocusRequest,
  onOpen,
  onArrow,
  registerCardRef,
}: QueueColumnProps): React.JSX.Element {
  return (
    <section
      role="region"
      aria-label={columnLabel(status)}
      data-testid={`queue-column-${status}`}
      className="queue-column stack"
      data-gap="3"
    >
      <h2 className="queue-column-label">{columnLabel(status)}</h2>
      {items.length === 0 ? (
        <p className="muted">No items</p>
      ) : (
        <ul className="stack" data-gap="2">
          {items.map((item) => (
            <li key={item.id}>
              <WorkCard
                item={item}
                showReviewHold={showReviewHold && status === 'planned'}
                showReviewCapacityUnknown={showReviewCapacityUnknown && status === 'planned'}
                onImplement={onImplement}
                implementBlocked={implementBlocked}
                implementStarting={implementPendingId === item.id}
                onFocusRequest={onFocusRequest}
                onOpen={onOpen}
                onArrow={onArrow}
                tabIndex={effectiveFocusId === item.id ? 0 : -1}
                cardRef={(element) => {
                  registerCardRef(item.id, element);
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Work queue grouped by lifecycle state. */
export function QueuePage(): React.JSX.Element {
  const navigate = useNavigate();
  const workItemsQuery = useWorkItems({ limit: PAGE_LIMIT_MAX });
  const {
    data: workItemsData,
    hasNextPage: workItemsHasNextPage,
    isFetchingNextPage: workItemsFetchingNextPage,
    isFetchNextPageError: workItemsFetchNextPageError,
    fetchNextPage: fetchNextWorkItemsPage,
    isError: workItemsQueryError,
  } = workItemsQuery;
  const runsQuery = useRuns({ limit: PAGE_LIMIT_MAX });
  const {
    data: runsData,
    hasNextPage: runsHasNextPage,
    isFetchingNextPage: runsFetchingNextPage,
    isFetchNextPageError: runsFetchNextPageError,
    fetchNextPage: fetchNextRunsPage,
    isError: runsQueryError,
  } = runsQuery;
  const prsQuery = usePrs({ limit: PAGE_LIMIT_MAX });
  const settingsQuery = useSettings();
  const startIntake = useStartIntake();

  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [implementPendingId, setImplementPendingId] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());

  const registerCardRef = useCallback((id: string, element: HTMLElement | null): void => {
    if (element === null) {
      cardRefs.current.delete(id);
      return;
    }
    cardRefs.current.set(id, element);
  }, []);

  useEffect(() => {
    if (
      workItemsHasNextPage &&
      !workItemsFetchingNextPage &&
      !workItemsQueryError &&
      !workItemsFetchNextPageError
    ) {
      void fetchNextWorkItemsPage();
    }
  }, [
    fetchNextWorkItemsPage,
    workItemsData,
    workItemsFetchNextPageError,
    workItemsFetchingNextPage,
    workItemsHasNextPage,
    workItemsQueryError,
  ]);

  useEffect(() => {
    if (runsHasNextPage && !runsFetchingNextPage && !runsQueryError && !runsFetchNextPageError) {
      void fetchNextRunsPage();
    }
  }, [
    fetchNextRunsPage,
    runsData,
    runsFetchNextPageError,
    runsFetchingNextPage,
    runsHasNextPage,
    runsQueryError,
  ]);

  const items = useMemo(() => flattenPages(workItemsData), [workItemsData]);
  const grouped = useMemo(() => groupByStatus(items), [items]);

  const runs = useMemo(() => flattenPages(runsQuery.data), [runsQuery.data]);
  const activeRuns = useMemo(() => runningRuns(runs), [runs]);
  const runCounts = useMemo(() => runningRunCounts(runs), [runs]);

  const limitsUnknown = settingsQuery.isError || settingsQuery.isLoading;
  const maxConcurrent = settingNumber(
    settingsQuery.data,
    'runs.maxConcurrent',
    settingDefault('runs.maxConcurrent'),
  );
  const maxPerRepo = settingNumber(
    settingsQuery.data,
    'runs.maxConcurrentPerRepo',
    settingDefault('runs.maxConcurrentPerRepo'),
  );
  const reviewLimit = reviewCapacityLimit(settingsQuery.data);
  const agentReviewCount = useMemo(
    () => agentPrsAwaitingReview(flattenPages(prsQuery.data)),
    [prsQuery.data],
  );
  const reviewCapacityInputsUnknown =
    agentReviewCount === null ||
    prsQuery.isError ||
    prsQuery.isLoading ||
    settingsQuery.isError ||
    settingsQuery.isLoading;
  const reviewAtCapacity =
    !reviewCapacityInputsUnknown && isAtCapacity(agentReviewCount, reviewLimit);

  const runsUnknown =
    runsQuery.isError ||
    runsQuery.hasNextPage ||
    runsQuery.isFetchingNextPage ||
    runsQuery.isLoading;
  const prsUnknown = prsQuery.isError || prsQuery.isLoading;

  const orderedIds = useMemo((): readonly string[] => {
    const ids: string[] = [];
    for (const status of QUEUE_COLUMN_ORDER) {
      for (const item of grouped[status]) {
        ids.push(item.id);
      }
    }
    return ids;
  }, [grouped]);

  const effectiveFocusId =
    focusedId !== null && orderedIds.includes(focusedId) ? focusedId : (orderedIds[0] ?? null);

  const focusCard = useCallback((id: string): void => {
    setFocusedId(id);
    requestAnimationFrame(() => {
      cardRefs.current.get(id)?.focus();
    });
  }, []);

  const focusNextCard = useCallback(
    (direction: 1 | -1): void => {
      if (orderedIds.length === 0) {
        return;
      }
      const current = effectiveFocusId ?? orderedIds[0];
      const index = orderedIds.indexOf(current ?? '');
      const nextIndex = index < 0 ? 0 : (index + direction + orderedIds.length) % orderedIds.length;
      const nextId = orderedIds[nextIndex];
      if (nextId !== undefined) {
        focusCard(nextId);
      }
    },
    [effectiveFocusId, focusCard, orderedIds],
  );

  const handleOpen = useCallback(
    (item: WorkItemResponse): void => {
      const path = workItemOpenPath(item);
      if (path !== null) {
        void navigate(path);
      }
    },
    [navigate],
  );

  const implementBlocked = implementPendingId !== null || startIntake.isPending;

  const handleImplement = useCallback(
    (workItemId: string): void => {
      if (implementPendingId !== null || startIntake.isPending) {
        return;
      }
      setOperationError(null);
      setImplementPendingId(workItemId);
      startIntake.mutate(
        { workItemId },
        {
          onSuccess: (response) => {
            setImplementPendingId(null);
            void navigate(`/intake/${response.id}`);
          },
          onError: (error) => {
            setImplementPendingId(null);
            if (isApiError(error)) {
              if (error.code === 'rate_limited') {
                setOperationError(error.detail ?? 'Rate limited. Try again shortly.');
                return;
              }
              setOperationError(error.detail ?? error.title);
              return;
            }
            setOperationError(COPY.error.default);
          },
        },
      );
    },
    [implementPendingId, navigate, startIntake],
  );

  const loading = workItemsQuery.isLoading;

  const workItemsStillLoading = workItemsHasNextPage || workItemsFetchingNextPage;

  return (
    <div data-testid="queue-page" className="stack" data-gap="6">
      <header className="stack" data-gap="2">
        <h1>Work queue</h1>
        <p className="muted">Items by state; implement always starts intake.</p>
      </header>

      {loading ? <Skeleton lines={5} testId="queue-loading" /> : null}

      {!loading && workItemsQuery.isError ? (
        <div role="alert" className="stripe" data-tone="danger" data-testid="queue-error">
          <p>{workItemsQuery.error?.title ?? COPY.error.default}</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void workItemsQuery.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {!loading && !workItemsQuery.isError ? (
        <>
          <CapacityBar
            runningTotal={activeRuns.length}
            maxConcurrent={maxConcurrent}
            limitsUnknown={limitsUnknown}
            maxPerRepo={maxPerRepo}
            runningByRepo={runCounts.byRepo}
            runningWithoutRepo={runCounts.withoutRepo}
            reviewCount={agentReviewCount}
            reviewLimit={reviewLimit}
            runsUnknown={runsUnknown}
            prsUnknown={prsUnknown}
            reviewHoldUnevaluated={reviewCapacityInputsUnknown}
          />
          {workItemsStillLoading ? (
            <p role="status" data-testid="queue-items-loading" className="muted">
              Loading remaining work items…
            </p>
          ) : null}
          {operationError !== null ? (
            <div
              role="alert"
              className="stripe"
              data-tone="danger"
              data-testid="queue-operation-error"
            >
              <p>{operationError}</p>
            </div>
          ) : null}
          {items.length === 0 && !workItemsStillLoading ? (
            <EmptyState
              title="Queue is empty"
              description="Import tickets or create work items to fill the queue."
              testId="queue-empty"
            />
          ) : null}
          {items.length > 0 ? (
            <div className="queue-board cluster" data-gap="4" data-align="start">
              {QUEUE_COLUMN_ORDER.map((status) => (
                <QueueColumn
                  key={status}
                  status={status}
                  items={grouped[status]}
                  showReviewHold={reviewAtCapacity}
                  showReviewCapacityUnknown={reviewCapacityInputsUnknown}
                  onImplement={handleImplement}
                  implementBlocked={implementBlocked}
                  implementPendingId={implementPendingId}
                  effectiveFocusId={effectiveFocusId}
                  onFocusRequest={setFocusedId}
                  onOpen={handleOpen}
                  onArrow={focusNextCard}
                  registerCardRef={registerCardRef}
                />
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
