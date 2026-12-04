// SPDX-License-Identifier: Apache-2.0
/** Side drawer that resolves exactly one contest per human action. */

import { assertNever } from '@ambrosio/kernel';
import {
  CONTEST_RESOLUTION_BASES,
  type Contest,
  type ContestResolutionBasis,
  type ResolveContestRequest,
} from '@ambrosio/schemas';
import { useState } from 'react';

import { useResolveContest } from '../../api/hooks/knowledge';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { readContestSideMeta, type ContestSideMeta } from './knowledge-fields';

export type ContestAction = ResolveContestRequest['decision'];

const ACTIONS: readonly ContestAction[] = ['reject', 'supersede', 'coexist'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function actionLabel(action: ContestAction): string {
  switch (action) {
    case 'reject':
      return 'Keep incumbent (reject challenger)';
    case 'supersede':
      return 'Supersede incumbent';
    case 'coexist':
      return 'Coexist by scope';
    default:
      return assertNever(action);
  }
}

function SideBadges({
  meta,
  prefix,
}: {
  readonly meta: ContestSideMeta;
  readonly prefix: string;
}): React.JSX.Element {
  return (
    <div className="cluster" data-gap="2">
      <Badge tone="neutral" data-testid={`${prefix}-origin`}>
        {`origin: ${meta.originKey ?? 'unknown'}`}
      </Badge>
      <Badge tone="info" data-testid={`${prefix}-authority`}>
        {`authority: ${meta.authorityClass ?? 'unknown'}`}
      </Badge>
    </div>
  );
}

export type ContestResolutionDrawerProps = {
  readonly contest: Contest | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
};

export function ContestResolutionDrawer({
  contest,
  open,
  onOpenChange,
}: ContestResolutionDrawerProps): React.JSX.Element {
  const resolve = useResolveContest();
  const [basis, setBasis] = useState<ContestResolutionBasis>('evidence');
  const [reason, setReason] = useState('');
  const [scope, setScope] = useState('');
  const [refiningProposalId, setRefiningProposalId] = useState('');
  const [error, setError] = useState<string | undefined>();

  const incumbent = contest?.sides[0];
  const challenger = contest?.sides[1];
  const actionable = contest?.status === 'open';
  const reasonReady = reason.trim().length > 0;
  const coexistReady = scope.trim().length > 0 && UUID_PATTERN.test(refiningProposalId.trim());

  const isReady = (action: ContestAction): boolean => {
    if (!actionable || !reasonReady) {
      return false;
    }
    return action === 'coexist' ? coexistReady : true;
  };

  const buildRequest = (action: ContestAction): ResolveContestRequest => {
    switch (action) {
      case 'reject':
        return { decision: 'reject', basis, reason: reason.trim() };
      case 'supersede':
        return { decision: 'supersede', basis, reason: reason.trim() };
      case 'coexist':
        return {
          decision: 'coexist',
          basis,
          reason: `Scope: ${scope.trim()}. ${reason.trim()}`,
          refiningProposalId: refiningProposalId.trim(),
        };
      default:
        return assertNever(action);
    }
  };

  const handleAction = async (action: ContestAction): Promise<void> => {
    if (contest === undefined || !isReady(action)) {
      return;
    }
    setError(undefined);
    try {
      await resolve.mutateAsync({ id: contest.id, ...buildRequest(action) });
      setReason('');
      setScope('');
      setRefiningProposalId('');
      onOpenChange(false);
    } catch {
      setError('The contest could not be resolved. Review it and try again.');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Resolve contest"
        description="Each action resolves this contest only. Recency is never a reason."
        testId="contest-drawer"
        className="contest-drawer"
      >
        {contest === undefined || incumbent === undefined || challenger === undefined ? (
          <p className="muted">No contest selected.</p>
        ) : (
          <div className="stack" data-gap="4">
            <div className="contest-sides">
              <section className="contest-side stack" data-gap="2" data-testid="contest-incumbent">
                <h3>Incumbent</h3>
                <Badge tone="neutral" data-testid="contest-incumbent-ref">
                  {incumbent.unitRef}
                </Badge>
                <SideBadges meta={readContestSideMeta(incumbent)} prefix="contest-incumbent" />
                <p>{incumbent.statement}</p>
              </section>
              <section className="contest-side stack" data-gap="2" data-testid="contest-challenger">
                <h3>Challenger</h3>
                <Badge tone="warning" data-testid="contest-challenger-ref">
                  {challenger.proposalId}
                </Badge>
                <SideBadges meta={readContestSideMeta(challenger)} prefix="contest-challenger" />
                <p>{challenger.statement}</p>
              </section>
            </div>
            {!actionable ? (
              <p className="muted" role="status" data-testid="contest-readonly">
                {contest.status === 'pending'
                  ? 'This contest is waiting for a second independent origin. It cannot be resolved yet.'
                  : 'This contest is already resolved.'}
              </p>
            ) : (
              <div className="stack" data-gap="3">
                <label className="stack" data-gap="1">
                  <span className="field-label">Basis</span>
                  <select
                    className="input"
                    data-testid="contest-basis"
                    value={basis}
                    onChange={(event) => {
                      setBasis(event.target.value as ContestResolutionBasis);
                    }}
                  >
                    {CONTEST_RESOLUTION_BASES.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="stack" data-gap="1">
                  <span className="field-label">Reason</span>
                  <Textarea
                    data-testid="contest-reason"
                    value={reason}
                    onChange={(event) => {
                      setReason(event.target.value);
                    }}
                  />
                </label>
                <label className="stack" data-gap="1">
                  <span className="field-label">Scope (required to coexist)</span>
                  <Input
                    data-testid="contest-scope"
                    value={scope}
                    onChange={(event) => {
                      setScope(event.target.value);
                    }}
                  />
                </label>
                <label className="stack" data-gap="1">
                  <span className="field-label">Refining proposal id (required to coexist)</span>
                  <Input
                    data-testid="contest-refining-proposal"
                    value={refiningProposalId}
                    onChange={(event) => {
                      setRefiningProposalId(event.target.value);
                    }}
                  />
                </label>
                <div className="cluster" data-gap="2">
                  {ACTIONS.map((action) => (
                    <Button
                      key={action}
                      size="sm"
                      variant={action === 'supersede' ? 'danger' : 'secondary'}
                      data-testid={`contest-action-${action}`}
                      disabled={!isReady(action) || resolve.isPending}
                      onClick={() => {
                        void handleAction(action);
                      }}
                    >
                      {actionLabel(action)}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {error !== undefined ? (
              <p role="alert" data-testid="contest-error">
                {error}
              </p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
