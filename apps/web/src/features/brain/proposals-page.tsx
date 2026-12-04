// SPDX-License-Identifier: Apache-2.0
/** Proposal review with exact accept, plus the contests waiting for a human. */

import { useMemo, useState } from 'react';

import { isApiError } from '../../api/errors';
import { useContests, useDecideProposal, useProposals } from '../../api/hooks/knowledge';
import { DiffView } from '../../components/ai/diff-view';
import { parseUnifiedDiff, type ParsedDiff } from '../../components/ai/unified-diff';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { ContestResolutionDrawer } from './contest-resolution-drawer';
import {
  describeOp,
  isBatchAcceptable,
  readProposalView,
  type ProposalView,
} from './knowledge-fields';

const STALE_PROPOSAL_CODES: ReadonlySet<string> = new Set([
  'base_revision_changed',
  'payload_hash_mismatch',
  'payload_changed',
  'ground_truth_changed',
]);

const REVIEW_AGAIN_MESSAGE = 'This proposal changed, review it again.';

function noop(): void {
  return undefined;
}

function parseDiff(text: string | undefined): ParsedDiff | undefined {
  if (text === undefined || text.length === 0) {
    return undefined;
  }
  const parsed = parseUnifiedDiff(text);
  return parsed.ok ? parsed.value : undefined;
}

type ProposalRowProps = {
  readonly view: ProposalView;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly notice: string | undefined;
  readonly onToggle: (id: string, selected: boolean) => void;
  readonly onAccept: (view: ProposalView) => void;
  readonly onReject: (view: ProposalView) => void;
};

function ProposalRow({
  view,
  selected,
  busy,
  notice,
  onToggle,
  onAccept,
  onReject,
}: ProposalRowProps): React.JSX.Element {
  const diff = useMemo(() => parseDiff(view.diff), [view.diff]);
  const opLabel = view.op === undefined ? undefined : describeOp(view.op).label;
  const open = view.status === 'open';
  return (
    <li className="work-row stack" data-gap="3" data-testid={`proposal-${view.id}`}>
      <div className="cluster" data-gap="2">
        {isBatchAcceptable(view) ? (
          <Checkbox
            label="Select for batch accept"
            checked={selected}
            data-testid={`proposal-select-${view.id}`}
            onCheckedChange={(checked) => {
              onToggle(view.id, checked === true);
            }}
          />
        ) : null}
        {opLabel !== undefined ? (
          <Badge tone="info" data-testid={`proposal-op-${view.id}`}>
            {view.op}
          </Badge>
        ) : null}
        <Badge tone="neutral">{view.status}</Badge>
        {view.authorityClass !== undefined ? (
          <Badge tone="neutral">{view.authorityClass}</Badge>
        ) : null}
        <span className="mono">{view.target}</span>
        {view.binding !== undefined ? (
          <span className="muted" data-testid={`proposal-baserev-${view.id}`}>
            base revision {view.binding.baseRev}
          </span>
        ) : null}
      </div>
      <p>{view.rationale}</p>
      {diff !== undefined ? (
        <div data-testid={`proposal-diff-${view.id}`}>
          <DiffView diff={diff} headSha="" findings={[]} onSelectFinding={noop} />
        </div>
      ) : null}
      {view.citations.length > 0 ? (
        <ul className="cluster" data-gap="2" aria-label="Citations">
          {view.citations.map((citation) => (
            <li key={citation}>
              <Badge tone="neutral">{citation}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {notice !== undefined ? (
        <p role="alert" data-testid={`proposal-notice-${view.id}`}>
          {notice}
        </p>
      ) : null}
      {open ? (
        <div className="cluster" data-gap="2">
          <Button
            size="sm"
            variant="primary"
            data-testid={`proposal-accept-${view.id}`}
            disabled={busy || view.binding === undefined}
            onClick={() => {
              onAccept(view);
            }}
          >
            Accept
          </Button>
          <Button
            size="sm"
            data-testid={`proposal-reject-${view.id}`}
            disabled={busy || view.binding === undefined}
            onClick={() => {
              onReject(view);
            }}
          >
            Reject
          </Button>
          {view.binding === undefined ? (
            <span className="muted">Accept and reject need the base revision and payload hash.</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function ProposalsPage(): React.JSX.Element {
  const proposalsQuery = useProposals({ limit: 50 });
  const openContestsQuery = useContests({ status: 'open', limit: 50 });
  const pendingContestsQuery = useContests({ status: 'pending', limit: 50 });
  const decide = useDecideProposal();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notices, setNotices] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [contestId, setContestId] = useState<string | undefined>();

  const views = (proposalsQuery.data?.pages.flatMap((page) => page.items) ?? []).map(
    readProposalView,
  );
  const contests = [
    ...(openContestsQuery.data?.pages.flatMap((page) => page.items) ?? []),
    ...(pendingContestsQuery.data?.pages.flatMap((page) => page.items) ?? []),
  ];
  const activeContest = contests.find((contest) => contest.id === contestId);
  const batchViews = views.filter((view) => selected.has(view.id) && isBatchAcceptable(view));

  const setNotice = (id: string, text: string | undefined): void => {
    setNotices((prev) => {
      const next = { ...prev };
      if (text === undefined) {
        delete next[id];
      } else {
        next[id] = text;
      }
      return next;
    });
  };

  /** Returns true when the decision was recorded; a stale proposal refetches and is never retried. */
  const runDecision = async (view: ProposalView, kind: 'accept' | 'reject'): Promise<boolean> => {
    setNotice(view.id, undefined);
    try {
      if (view.binding === undefined) {
        return false;
      }
      await decide.mutateAsync({
        id: view.id,
        decision: kind,
        baseRev: view.binding.baseRev,
        payloadHash: view.binding.payloadHash,
        ...(view.binding.groundTruthSha !== undefined
          ? { groundTruthSha: view.binding.groundTruthSha }
          : {}),
      });
      return true;
    } catch (error) {
      if (isApiError(error) && error.status === 409 && STALE_PROPOSAL_CODES.has(error.code)) {
        setNotice(view.id, REVIEW_AGAIN_MESSAGE);
        await proposalsQuery.refetch();
      } else {
        setNotice(view.id, 'The decision could not be recorded.');
      }
      return false;
    }
  };

  const handleSingle = async (view: ProposalView, kind: 'accept' | 'reject'): Promise<void> => {
    setBusy(true);
    await runDecision(view, kind);
    setBusy(false);
  };

  const handleBatch = async (): Promise<void> => {
    setBusy(true);
    for (const view of batchViews) {
      const recorded = await runDecision(view, 'accept');
      if (!recorded) {
        break;
      }
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(view.id);
        return next;
      });
    }
    setBusy(false);
  };

  if (proposalsQuery.isLoading) {
    return (
      <div data-testid="brain-proposals" aria-label="Loading proposals">
        <Skeleton />
      </div>
    );
  }
  if (proposalsQuery.isError) {
    return (
      <div data-testid="brain-proposals" role="alert">
        Proposals could not be loaded.
      </div>
    );
  }

  return (
    <section className="stack" data-gap="6" data-testid="brain-proposals" aria-label="Proposals">
      {contests.length > 0 ? (
        <div className="stack" data-gap="2" data-testid="brain-contests">
          <h2>Contests</h2>
          <ul className="work-list stack" data-gap="2">
            {contests.map((contest) => (
              <li
                key={contest.id}
                className="work-row cluster"
                data-gap="3"
                data-testid={`contest-${contest.id}`}
              >
                <span className="mono">{contest.unitKey}</span>
                <Button
                  size="sm"
                  data-testid={`contest-open-${contest.id}`}
                  onClick={() => {
                    setContestId(contest.id);
                  }}
                >
                  {contest.status === 'open' ? 'Resolve' : 'View'}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="stack" data-gap="3">
        <div className="cluster" data-gap="3">
          <h2>Proposals</h2>
          <Button
            size="sm"
            variant="primary"
            data-testid="proposals-batch-accept"
            disabled={busy || batchViews.length === 0}
            onClick={() => {
              void handleBatch();
            }}
          >
            {`Accept selected (${batchViews.length})`}
          </Button>
        </div>
        {views.length === 0 ? (
          <EmptyState title="No proposals" description="Agents have nothing waiting for review." />
        ) : (
          <ul className="work-list stack" data-gap="3">
            {views.map((view) => (
              <ProposalRow
                key={view.id}
                view={view}
                selected={selected.has(view.id)}
                busy={busy}
                notice={notices[view.id]}
                onToggle={(id, isSelected) => {
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (isSelected) {
                      next.add(id);
                    } else {
                      next.delete(id);
                    }
                    return next;
                  });
                }}
                onAccept={(target) => {
                  void handleSingle(target, 'accept');
                }}
                onReject={(target) => {
                  void handleSingle(target, 'reject');
                }}
              />
            ))}
          </ul>
        )}
      </div>
      <ContestResolutionDrawer
        contest={activeContest}
        open={activeContest !== undefined}
        onOpenChange={(next) => {
          if (!next) {
            setContestId(undefined);
          }
        }}
      />
    </section>
  );
}
