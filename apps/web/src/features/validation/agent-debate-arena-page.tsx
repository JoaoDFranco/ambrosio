// SPDX-License-Identifier: Apache-2.0
/** Agent debate arena: author against refuter with capped rounds and a human referee. */

import { assertNever } from '@ambrosio/kernel';
import {
  DEBATE_MAX_ROUNDS_VALUE,
  DEBATE_REFEREE_ACTIONS,
  type DebateRefereeAction,
  type DebateResponse,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useDebate, useRefereeDebate } from '../../api/hooks/validation-v2';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';

const TURN_WORD_LIMIT = 90;

type Turn = DebateResponse['turns'][number];
type Critique = DebateResponse['critiques'][number];

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

function actionLabel(action: DebateRefereeAction): string {
  switch (action) {
    case 'agree_with_refuter':
      return 'Agree with refuter';
    case 'dismiss_critique':
      return 'Dismiss critique';
    case 'turn_into_hard_constraint':
      return 'Turn into hard constraint';
    default:
      return assertNever(action);
  }
}

function critiqueStatusLabel(status: Critique['status']): string {
  switch (status) {
    case 'open':
      return 'Open';
    case 'agreed':
      return 'Agreed with refuter';
    case 'dismissed':
      return 'Dismissed';
    case 'hard_constraint':
      return 'Hard constraint';
    default:
      return assertNever(status);
  }
}

function critiqueTone(status: Critique['status']): BadgeTone {
  switch (status) {
    case 'open':
      return 'warning';
    case 'agreed':
      return 'success';
    case 'dismissed':
      return 'neutral';
    case 'hard_constraint':
      return 'accent';
    default:
      return assertNever(status);
  }
}

function stopReason(debate: DebateResponse): string | null {
  const status = debate.status;
  switch (status) {
    case 'max_rounds':
      return `The debate stopped after ${DEBATE_MAX_ROUNDS_VALUE} rounds.`;
    case 'open':
      return debate.turns.some((turn) => turn.truncated)
        ? `A turn reached the ${TURN_WORD_LIMIT} word limit and was cut off.`
        : null;
    default:
      return assertNever(status);
  }
}

type TurnViewProps = { readonly turn: Turn; readonly number: number };

function TurnView({ turn, number }: TurnViewProps): React.JSX.Element {
  const words = wordCount(turn.text);
  return (
    <li className="work-row stack" data-gap="1" data-testid={`debate-turn-${number}`}>
      <div className="cluster" data-gap="2">
        <Badge>Round {turn.round}</Badge>
        <span
          className="muted"
          data-testid={`debate-words-${number}`}
          data-over={words > TURN_WORD_LIMIT ? 'true' : 'false'}
        >
          {words} / {TURN_WORD_LIMIT} words
        </span>
        {turn.truncated ? <Badge tone="warning">truncated</Badge> : null}
      </div>
      <p>{turn.text}</p>
      {turn.critiqueId !== null ? <p className="muted">Cites critique {turn.critiqueId}</p> : null}
    </li>
  );
}

/** Shows both sides of the debate named by the route and the referee controls for open critiques. */
export function AgentDebateArenaPage(): React.JSX.Element {
  const params = useParams();
  const debateId = params['id'];
  const debateQuery = useDebate(debateId);
  const referee = useRefereeDebate();
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const debate = debateQuery.data;
  const openCritique = debate?.critiques.find((critique) => critique.status === 'open');
  const sameFamily =
    debate !== undefined && debate.authorFamily.familyId === debate.criticFamily.familyId;
  const reasonText = reason.trim();

  const decide = (action: DebateRefereeAction): void => {
    if (debateId === undefined || openCritique === undefined || referee.isPending) {
      return;
    }
    setNotice(null);
    referee.mutate(
      {
        id: debateId,
        request: {
          critiqueId: openCritique.id,
          action,
          ...(reasonText.length === 0 ? {} : { reason: reasonText }),
        },
      },
      {
        onSuccess: () => {
          setReason('');
          setNotice(`Recorded: ${actionLabel(action).toLowerCase()}.`);
        },
        onError: (error) => {
          setNotice(
            isApiError(error) && error.status === 409
              ? 'The debate changed; review it again.'
              : error.title,
          );
        },
      },
    );
  };

  const stop = debate === undefined ? null : stopReason(debate);
  const authorTurns = debate?.turns.filter((turn) => turn.side === 'author') ?? [];
  const refuterTurns = debate?.turns.filter((turn) => turn.side === 'refuter') ?? [];

  return (
    <div className="stack" data-gap="4" data-testid="debate-page">
      <header className="stack" data-gap="2">
        <h1>Debate arena</h1>
        {debate !== undefined ? (
          <div className="cluster" data-gap="2" data-wrap="true">
            <Badge tone="info" data-testid="debate-round">
              Round {debate.round} of {DEBATE_MAX_ROUNDS_VALUE}
            </Badge>
            <span className="muted" data-testid="debate-headline">
              {debate.critiques.filter((critique) => critique.status === 'open').length} open
              critiques, {debate.suppressedCritiques} suppressed.
            </span>
          </div>
        ) : null}
      </header>

      <p role="status" aria-live="polite" data-testid="debate-status">
        {notice ?? ''}
      </p>

      {debateQuery.isLoading ? <Skeleton lines={5} /> : null}
      {debateQuery.isError ? <p role="alert">{debateQuery.error.title}</p> : null}
      {debateId === undefined ? (
        <EmptyState title="Unknown debate" description="The debate link is malformed." />
      ) : null}

      {debate !== undefined ? (
        <>
          {sameFamily ? (
            <p role="alert" data-testid="debate-same-family">
              Author and refuter use the same model family ({debate.authorFamily.familyId}), so the
              refutation is not independent.
            </p>
          ) : null}
          {debate.banners.map((banner) => (
            <p key={banner} role="note" data-testid="debate-banner">
              {banner}
            </p>
          ))}
          {stop !== null ? (
            <p data-testid="debate-stop-reason" role="note">
              {stop}
            </p>
          ) : null}

          <div className="split" data-gap="4">
            <section className="stack" data-gap="2" aria-label="Author" data-testid="debate-author">
              <h2>Author</h2>
              <p className="muted" data-testid="debate-author-family">
                {debate.authorFamily.familyId}
              </p>
              <ol className="stack" data-gap="2">
                {authorTurns.map((turn) => (
                  <TurnView
                    key={`${turn.round}-author`}
                    turn={turn}
                    number={debate.turns.indexOf(turn) + 1}
                  />
                ))}
              </ol>
            </section>
            <section
              className="stack"
              data-gap="2"
              aria-label="Refuter"
              data-testid="debate-refuter"
            >
              <h2>Refuter</h2>
              <p className="muted" data-testid="debate-refuter-family">
                {debate.criticFamily.familyId}
              </p>
              <ol className="stack" data-gap="2">
                {refuterTurns.map((turn) => (
                  <TurnView
                    key={`${turn.round}-refuter`}
                    turn={turn}
                    number={debate.turns.indexOf(turn) + 1}
                  />
                ))}
              </ol>
            </section>
          </div>

          <section className="stack" data-gap="2" aria-label="Critiques">
            <h2>Critiques</h2>
            <ul className="stack" data-gap="2">
              {debate.critiques.map((critique) => (
                <li key={critique.id} data-testid={`debate-critique-${critique.id}`}>
                  <Badge tone={critiqueTone(critique.status)}>
                    {critiqueStatusLabel(critique.status)}
                  </Badge>{' '}
                  {critique.text}
                  {critique.reason !== null ? (
                    <span className="muted"> Reason: {critique.reason}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          {openCritique !== undefined ? (
            <section className="stack" data-gap="2" aria-label="Referee">
              <h2>Referee</h2>
              <p>{openCritique.text}</p>
              <label className="stack" data-gap="1">
                <span>Note (optional)</span>
                <Textarea
                  data-testid="debate-referee-reason"
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                  }}
                />
              </label>
              <div className="cluster" data-gap="2" data-wrap="true">
                {DEBATE_REFEREE_ACTIONS.map((action) => (
                  <Button
                    key={action}
                    type="button"
                    data-testid={`debate-referee-${action}`}
                    disabled={referee.isPending}
                    onClick={() => {
                      decide(action);
                    }}
                  >
                    {actionLabel(action)}
                  </Button>
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
