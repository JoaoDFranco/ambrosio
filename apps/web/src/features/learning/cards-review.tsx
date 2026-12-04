// SPDX-License-Identifier: Apache-2.0
/** Spaced-repetition review of cards bound to one unit revision. */

import { assertNever } from '@ambrosio/kernel';
import type { ReviewLearningCardRequest } from '@ambrosio/schemas';
import { useEffect, useMemo, useState } from 'react';

import { useDueLearningCards, useReviewLearningCard } from '../../api/hooks/learning';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { normaliseEvent } from '../../lib/shortcuts';

type Rating = ReviewLearningCardRequest['rating'];

const RATINGS: readonly {
  readonly rating: Rating;
  readonly key: string;
  readonly label: string;
}[] = [
  { rating: 'again', key: '1', label: 'Again' },
  { rating: 'hard', key: '2', label: 'Hard' },
  { rating: 'good', key: '3', label: 'Good' },
  { rating: 'easy', key: '4', label: 'Easy' },
];

function ratingForKey(key: string): Rating | undefined {
  return RATINGS.find((entry) => entry.key === key)?.rating;
}

function describeRating(rating: Rating): string {
  switch (rating) {
    case 'again':
      return 'Again';
    case 'hard':
      return 'Hard';
    case 'good':
      return 'Good';
    case 'easy':
      return 'Easy';
    default:
      return assertNever(rating);
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
}

export function CardsReview(): React.JSX.Element {
  const due = useDueLearningCards();
  const review = useReviewLearningCard();
  const [error, setError] = useState<string | null>(null);

  const cards = useMemo(() => due.data?.items ?? [], [due.data]);
  const rateable = useMemo(() => cards.filter((card) => card.suspended !== true), [cards]);
  const suspended = useMemo(() => cards.filter((card) => card.suspended === true), [cards]);
  const current = rateable[0];
  const currentId = current?.id;
  const reviewing = review.isPending;
  const mutateReview = review.mutateAsync;

  useEffect(() => {
    if (currentId === undefined) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target) || reviewing) {
        return;
      }
      const combo = normaliseEvent(event);
      const rating = combo === null ? undefined : ratingForKey(combo);
      if (rating === undefined) {
        return;
      }
      event.preventDefault();
      setError(null);
      void mutateReview({ id: currentId, rating }).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'The rating could not be saved.');
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [currentId, reviewing, mutateReview]);

  const rate = (id: string, rating: Rating): void => {
    setError(null);
    void mutateReview({ id, rating }).catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : 'The rating could not be saved.');
    });
  };

  return (
    <div className="stack" data-gap="6" data-testid="cards-review">
      <h1>Cards</h1>
      {due.isError ? (
        <p role="alert" data-testid="cards-load-error">
          Due cards could not be loaded.
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" data-testid="cards-error">
          {error}
        </p>
      ) : null}
      {current === undefined && !due.isLoading ? (
        <EmptyState
          title="No cards due"
          description="Cards come back when their review date arrives."
          testId="cards-empty"
        />
      ) : null}
      {current !== undefined ? (
        <Card as="article" data-testid={`card-${current.id}`}>
          <div className="stack" data-gap="3">
            <div className="cluster" data-gap="2">
              <Badge data-testid="card-unit-ref">{current.unitRef}</Badge>
              {current.scope !== null ? <span className="muted">{current.scope}</span> : null}
            </div>
            <p data-testid="card-front">{current.front}</p>
            <div className="cluster" data-gap="2" role="group" aria-label="Rate recall">
              {RATINGS.map((entry) => (
                <Button
                  key={entry.rating}
                  size="sm"
                  data-testid={`card-rate-${entry.rating}`}
                  disabled={reviewing}
                  aria-keyshortcuts={entry.key}
                  onClick={() => {
                    rate(current.id, entry.rating);
                  }}
                >
                  {describeRating(entry.rating)} ({entry.key})
                </Button>
              ))}
            </div>
            <p className="muted">{rateable.length} due</p>
          </div>
        </Card>
      ) : null}
      {suspended.length > 0 ? (
        <section
          className="stack"
          data-gap="3"
          data-testid="cards-suspended"
          aria-label="Suspended"
        >
          <h2>Suspended</h2>
          <ul className="stack" data-gap="2">
            {suspended.map((card) => (
              <li key={card.id} data-testid={`card-suspended-${card.id}`}>
                <Badge tone="warning">successor drafted</Badge> <span>{card.unitRef}</span>
                <p className="muted">
                  The unit revision this card is bound to was superseded, so it cannot be rated.
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
