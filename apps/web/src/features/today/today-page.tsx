// SPDX-License-Identifier: Apache-2.0
/** Today operational dashboard for the console shell pane. */

import { assertNever } from '@ambrosio/kernel';
import type { EventEnvelope } from '@ambrosio/schemas';
import { PauseCircle, Radio } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { useDigests } from '../../api/hooks/learning';
import { useProposals } from '../../api/hooks/knowledge';
import { useEventStream, useSettings } from '../../api/hooks/platform';
import { usePrs } from '../../api/hooks/reviews';
import { useRuns } from '../../api/hooks/work';
import type { ApiError } from '../../api/errors';
import type { ChipReference } from '../../components/ai/reference-chips';
import { Markdown } from '../../components/ai/markdown';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { COPY } from '../../lib/copy';
import { formatDuration } from '../../lib/format';

import {
  agentPrsAwaitingReview,
  blockingReason,
  ciLabel,
  countOpenProposals,
  currentRunStep,
  digestHeadlineMarkdown,
  flattenPages,
  hasMorePages,
  isAtCapacity,
  newestOvernightDigest,
  pendingGates,
  prCreatedAge,
  prExternalKey,
  prRepoLabel,
  prStableKey,
  prsAwaitingReview,
  reviewCapacityLimit,
  runElapsedMs,
  runningRuns,
  workItemKey,
} from './today-derivations';

const LIVE_ANNOUNCE_THROTTLE_MS = 5_000;

// Default chosen: one tick per second keeps elapsed times fresh without heavy re-renders.
// eslint-disable-next-line react-refresh/only-export-components -- exported interval is part of the screen contract
export const RUN_ELAPSED_TICK_MS = 1_000;

type SectionQuery = {
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly error: ApiError | null;
  readonly refetch: () => void;
};

type TodaySectionProps = {
  readonly sectionId: string;
  readonly headingId: string;
  readonly title: string;
  readonly testId: string;
  readonly query: SectionQuery;
  readonly children: ReactNode;
};

function isTodayStreamEvent(type: EventEnvelope['type']): boolean {
  return (
    type.startsWith('run.') ||
    type.startsWith('gate.') ||
    type === 'pr.synced' ||
    type === 'proposal.created' ||
    type === 'proposal.decided' ||
    type === 'digest.created'
  );
}

function TodaySection({
  sectionId,
  headingId,
  title,
  testId,
  query,
  children,
}: TodaySectionProps): React.JSX.Element {
  return (
    <section
      id={sectionId}
      data-testid={testId}
      className="stack"
      data-gap="3"
      aria-labelledby={headingId}
    >
      <h2 id={headingId}>{title}</h2>
      {query.isLoading ? <Skeleton lines={3} /> : null}
      {!query.isLoading && query.isError ? (
        <div role="alert" className="stack" data-gap="2">
          <p>{query.error?.title ?? COPY.error.default}</p>
          <Button type="button" variant="secondary" size="sm" onClick={() => query.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {!query.isLoading && !query.isError ? children : null}
    </section>
  );
}

function SectionEmpty({
  title,
  description,
}: {
  readonly title: string;
  readonly description?: string;
}): React.JSX.Element {
  return <EmptyState title={title} description={description} />;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => {
      setReduced(media.matches);
    };
    media.addEventListener('change', update);
    return () => {
      media.removeEventListener('change', update);
    };
  }, []);
  return reduced;
}

/** Renders the console landing dashboard with live operational sections. */
export function TodayPage(): React.JSX.Element {
  const navigate = useNavigate();
  const [now, setNow] = useState(() => new Date());
  const reducedMotion = usePrefersReducedMotion();
  const runsQuery = useRuns({ limit: 100 });
  const prsQuery = usePrs({ limit: 100 });
  const proposalsQuery = useProposals({ limit: 200 });
  const settingsQuery = useSettings();
  const digestsQuery = useDigests('overnight', { limit: 5 });
  const stream = useEventStream();

  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const lastAnnounceAt = useRef(0);
  const processedEventIndex = useRef(0);
  const announceGeneration = useRef(0);
  const throttleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const runs = useMemo(() => runningRuns(flattenPages(runsQuery.data)), [runsQuery.data]);
  const runsPartial = hasMorePages(runsQuery.data);

  useEffect(() => {
    if (runs.length === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setNow(new Date());
    }, RUN_ELAPSED_TICK_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [runs.length]);

  useEffect(() => {
    return () => {
      if (throttleTimer.current !== undefined) {
        clearTimeout(throttleTimer.current);
      }
    };
  }, []);

  const flushLiveAnnouncement = useCallback((): void => {
    announceGeneration.current += 1;
    setLiveAnnouncement(`Today dashboard updated (${announceGeneration.current}).`);
    lastAnnounceAt.current = Date.now();
  }, []);

  useEffect(() => {
    if (stream.events.length < processedEventIndex.current) {
      processedEventIndex.current = 0;
    }
    const batch = stream.events.slice(processedEventIndex.current);
    if (batch.length === 0) {
      return;
    }
    processedEventIndex.current = stream.events.length;

    let watched = 0;
    for (const event of batch) {
      if (!isTodayStreamEvent(event.type)) {
        continue;
      }
      watched += 1;
    }
    if (watched === 0) {
      return;
    }

    const elapsed = Date.now() - lastAnnounceAt.current;
    if (elapsed >= LIVE_ANNOUNCE_THROTTLE_MS) {
      flushLiveAnnouncement();
      return;
    }
    if (throttleTimer.current === undefined) {
      throttleTimer.current = setTimeout(() => {
        throttleTimer.current = undefined;
        flushLiveAnnouncement();
      }, LIVE_ANNOUNCE_THROTTLE_MS - elapsed);
    }
  }, [stream.events, flushLiveAnnouncement]);

  const gates = useMemo(() => pendingGates(flattenPages(runsQuery.data)), [runsQuery.data]);
  const allPrs = useMemo(() => flattenPages(prsQuery.data), [prsQuery.data]);
  const awaitingPrs = useMemo(() => prsAwaitingReview(allPrs), [allPrs]);
  const prsPartial = hasMorePages(prsQuery.data);
  const openProposals = useMemo(
    () => countOpenProposals(flattenPages(proposalsQuery.data), hasMorePages(proposalsQuery.data)),
    [proposalsQuery.data],
  );
  const limit = reviewCapacityLimit(settingsQuery.data);
  const agentAwaitingCount = useMemo(
    () => (prsQuery.data === undefined ? null : agentPrsAwaitingReview(allPrs)),
    [allPrs, prsQuery.data],
  );
  const atCapacity = isAtCapacity(agentAwaitingCount, limit);

  const overnightDigest = useMemo(() => {
    const items = flattenPages(digestsQuery.data);
    return newestOvernightDigest(items);
  }, [digestsQuery.data]);

  const digestContent = useMemo(() => digestHeadlineMarkdown(overnightDigest), [overnightDigest]);

  const handleReferenceOpen = useCallback(
    (reference: ChipReference): void => {
      if (!reference.resolved) {
        return;
      }
      switch (reference.kind) {
        case 'unit': {
          const unitKey = reference.ref.split('@')[0] ?? reference.ref;
          void navigate(`/brain/units/${encodeURIComponent(unitKey)}`);
          break;
        }
        case 'pr':
          break;
        case 'run':
          void navigate(`/runs/${encodeURIComponent(reference.id)}`);
          break;
        case 'reference':
        case 'source':
        case 'code':
        case 'event':
          break;
        default:
          assertNever(reference);
      }
    },
    [navigate],
  );

  const runsSectionQuery: SectionQuery = {
    isLoading: runsQuery.isLoading,
    isError: runsQuery.isError,
    error: runsQuery.error,
    refetch: () => {
      void runsQuery.refetch();
    },
  };
  const gatesSectionQuery: SectionQuery = {
    isLoading: runsQuery.isLoading,
    isError: runsQuery.isError,
    error: runsQuery.error,
    refetch: () => {
      void runsQuery.refetch();
    },
  };
  const prsSectionQuery: SectionQuery = {
    isLoading: prsQuery.isLoading,
    isError: prsQuery.isError,
    error: prsQuery.error,
    refetch: () => {
      void prsQuery.refetch();
    },
  };
  const proposalsSectionQuery: SectionQuery = {
    isLoading: proposalsQuery.isLoading,
    isError: proposalsQuery.isError,
    error: proposalsQuery.error,
    refetch: () => {
      void proposalsQuery.refetch();
    },
  };
  const capacitySectionQuery: SectionQuery = {
    isLoading: settingsQuery.isLoading,
    isError: settingsQuery.isError,
    error: settingsQuery.error,
    refetch: () => {
      void settingsQuery.refetch();
    },
  };
  const digestSectionQuery: SectionQuery = {
    isLoading: digestsQuery.isLoading,
    isError: digestsQuery.isError,
    error: digestsQuery.error,
    refetch: () => {
      void digestsQuery.refetch();
    },
  };

  const pageTitleId = useId();
  const partialRunsNote = runsPartial ? 'Showing runs from the newest 100.' : null;
  const partialPrsNote = prsPartial ? 'Partial list: more PRs on later pages.' : null;

  return (
    <div className="stack" data-gap="6" data-testid="today-page">
      <h1 id={pageTitleId} className="sr-only">
        Today
      </h1>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <TodaySection
        sectionId="today-runs-section"
        headingId="today-runs-heading"
        title="Runs in progress"
        testId="today-runs"
        query={runsSectionQuery}
      >
        {partialRunsNote !== null ? <p className="muted">{partialRunsNote}</p> : null}
        {runs.length === 0 ? (
          <SectionEmpty
            title="No runs under sail"
            description="When an implementation run starts, it will appear here with live progress."
          />
        ) : (
          <ul className="stack" data-gap="2">
            {runs.map((run) => (
              <li key={run.id} data-testid={`today-run-${run.id}`}>
                <Link to={`/runs/${run.id}`} className="cluster" data-gap="2" data-wrap="true">
                  {!reducedMotion ? (
                    <Radio aria-hidden="true" focusable="false" className="live-dot" size={16} />
                  ) : null}
                  <span>{workItemKey(run)}</span>
                  <span className="muted">{run.workflowKey}</span>
                  <span className="muted">{currentRunStep(run)}</span>
                  <span className="muted">{run.runner}</span>
                  <span>{formatDuration(runElapsedMs(run, now))}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </TodaySection>

      <TodaySection
        sectionId="today-gates-section"
        headingId="today-gates-heading"
        title="Gates waiting"
        testId="today-gates"
        query={gatesSectionQuery}
      >
        {partialRunsNote !== null ? <p className="muted">{partialRunsNote}</p> : null}
        {gates.length === 0 ? (
          <SectionEmpty
            title="No gates on deck"
            description="Step gates that need your decision show up here until you open the run."
          />
        ) : (
          <ul className="stack" data-gap="2">
            {gates.map((gate) => (
              <li
                key={`${gate.runId}-${gate.gateId}`}
                data-testid={`today-gate-${gate.gateId}`}
                data-run-id={gate.runId}
              >
                <Link to={`/runs/${gate.runId}`}>
                  <span>{gate.gateLabel}</span>
                  <span className="muted"> on {gate.runLabel}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </TodaySection>

      <TodaySection
        sectionId="today-prs-section"
        headingId="today-prs-heading"
        title="PRs awaiting my review"
        testId="today-prs"
        query={prsSectionQuery}
      >
        <div className="stack" data-gap="3">
          {partialPrsNote !== null ? <p className="muted">{partialPrsNote}</p> : null}
          <p className="muted">
            Rows are open pull requests that still need a review decision. Requested-reviewer
            filtering will appear when the API reports it.
          </p>
          {awaitingPrs.length === 0 ? (
            <SectionEmpty title="Review inbox clear" description={COPY.empty.prs} />
          ) : (
            <ul className="stack" data-gap="2">
              {awaitingPrs.map((snapshot) => {
                const blocked = blockingReason(snapshot);
                const externalKey = prExternalKey(snapshot);
                return (
                  <li key={prStableKey(snapshot)} data-testid={`today-pr-${prStableKey(snapshot)}`}>
                    <Link to="/prs" className="stack" data-gap="1">
                      <span className="cluster" data-gap="2" data-wrap="true">
                        {externalKey !== undefined ? <strong>{externalKey}</strong> : null}
                        <span>{snapshot.pr.title}</span>
                        {snapshot.pr.authoredByAgent ? <Badge tone="accent">agent PR</Badge> : null}
                      </span>
                      <span className="cluster muted" data-gap="2" data-wrap="true">
                        <span>{prRepoLabel(snapshot)}</span>
                        <span>opened {prCreatedAge(snapshot, now)}</span>
                        <span>{ciLabel(snapshot.pr.ci.state)}</span>
                        {blocked !== undefined ? <span>blocking: {blocked}</span> : null}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          <p>
            <Link to="/prs">Open PR inbox</Link>
          </p>
        </div>
      </TodaySection>

      <TodaySection
        sectionId="today-proposals-section"
        headingId="today-proposals-heading"
        title="Proposals"
        testId="today-proposals"
        query={proposalsSectionQuery}
      >
        <p>
          <Link to="/brain/proposals">{openProposals.label}</Link>
        </p>
      </TodaySection>

      <TodaySection
        sectionId="today-capacity-section"
        headingId="today-capacity-heading"
        title="Review capacity"
        testId="today-capacity"
        query={capacitySectionQuery}
      >
        <div className="stack" data-gap="2">
          {agentAwaitingCount === null ? (
            <p>
              Agent PRs awaiting review: <strong>Unknown</strong> (limit {limit})
            </p>
          ) : (
            <p>
              {agentAwaitingCount} of {limit} agent PRs awaiting your review
            </p>
          )}
          <meter
            min={0}
            max={limit}
            value={agentAwaitingCount === null ? 0 : Math.min(agentAwaitingCount, limit)}
            data-state={agentAwaitingCount === null ? 'unknown' : 'known'}
            aria-valuemin={0}
            aria-valuenow={
              agentAwaitingCount === null ? undefined : Math.min(agentAwaitingCount, limit)
            }
            aria-valuemax={limit}
            aria-valuetext={
              agentAwaitingCount === null
                ? `Unknown agent PR count; limit ${limit}`
                : `${agentAwaitingCount} of ${limit}`
            }
            aria-label={
              agentAwaitingCount === null
                ? `Review capacity unknown; limit ${limit}`
                : `Review capacity ${agentAwaitingCount} of ${limit}`
            }
          />
          {atCapacity ? (
            <p className="cluster" data-gap="2" data-wrap="true">
              <PauseCircle aria-hidden="true" focusable="false" size={18} />
              <span>At capacity: new implementation runs are paused; intakes can still run</span>
            </p>
          ) : null}
        </div>
      </TodaySection>

      <TodaySection
        sectionId="today-digest-section"
        headingId="today-digest-heading"
        title="Overnight digest"
        testId="today-digest"
        query={digestSectionQuery}
      >
        {overnightDigest === undefined ? (
          <SectionEmpty
            title="No overnight digest yet"
            description="The morning report lands here after the night crew finishes."
          />
        ) : (
          <div className="stack" data-gap="3">
            {digestContent.markdown.length > 0 ? (
              <Markdown
                source={digestContent.markdown}
                references={digestContent.references}
                onOpenReference={handleReferenceOpen}
              />
            ) : null}
            <p>
              <Link to="/digests">Open all digests</Link>
            </p>
          </div>
        )}
      </TodaySection>
    </div>
  );
}
