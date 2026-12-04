// SPDX-License-Identifier: Apache-2.0
// Revision-bound learning cards: active-recall fronts, supersession and suspended review.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { LearningCardV2 } from '@ambrosio/schemas';

import { createCard, reviewCard, type CardRating } from './cards';

export type { LearningCardV2 };

export const CARD_BLANK = '____';

export type ActiveRecallFrontInput = {
  readonly scope: string;
  readonly assertion: string;
  readonly target: string;
};

export type BindCardInput = ActiveRecallFrontInput & {
  readonly unitKey: string;
  readonly revision: number;
  readonly unitRevisionId: string;
  readonly studyProjectSlug: string | null;
  readonly now: Date;
  readonly id: string;
};

export type UnitLifecycleChange = {
  readonly status: 'superseded' | 'deprecated' | 'disputed' | 'accepted';
  readonly successor: {
    readonly revision: number;
    readonly unitRevisionId: string;
    readonly assertion: string;
    readonly target: string;
  } | null;
  readonly now: Date;
  readonly newId: string;
};

export type UnitLifecycleOutcome = {
  readonly suspended: LearningCardV2 | null;
  readonly successorDraft: LearningCardV2 | null;
};

const SCOPE_SEPARATOR = ': ';

/** Builds "<scope>: <assertion>" with the first occurrence of the target replaced by a blank. */
export function activeRecallFront(input: ActiveRecallFrontInput): Result<string, AppError> {
  if (input.target.length === 0) {
    return err(appError('validation_failed', 'card target must not be empty'));
  }
  const at = input.assertion.indexOf(input.target);
  if (at < 0) {
    return err(appError('validation_failed', 'card target must occur in the assertion'));
  }
  const blanked =
    input.assertion.slice(0, at) + CARD_BLANK + input.assertion.slice(at + input.target.length);
  return ok(`${input.scope}${SCOPE_SEPARATOR}${blanked}`);
}

/** Binds a fresh card to one unit revision with initial scheduling state. */
export function bindCard(input: BindCardInput): Result<LearningCardV2, AppError> {
  if (input.unitKey.length === 0 || input.unitRevisionId.length === 0 || input.id.length === 0) {
    return err(appError('validation_failed', 'card unit key, revision id and id are required'));
  }
  if (!Number.isInteger(input.revision) || input.revision < 1) {
    return err(appError('validation_failed', 'card revision must be a positive integer'));
  }
  const front = activeRecallFront(input);
  if (!front.ok) {
    return front;
  }
  const fresh = createCard(input.unitKey, input.now);
  if (!fresh.ok) {
    return fresh;
  }
  return ok({
    id: input.id,
    unitKey: input.unitKey,
    revision: input.revision,
    unitRevisionId: input.unitRevisionId,
    studyProjectSlug: input.studyProjectSlug,
    front: front.value,
    back: input.target,
    fsrsState: fresh.value.fsrsState,
    dueAt: fresh.value.dueAt,
    suspendedAt: null,
    successorOf: null,
  });
}

function scopeOfFront(front: string): string {
  const at = front.indexOf(SCOPE_SEPARATOR);
  return at < 0 ? '' : front.slice(0, at);
}

/**
 * Supersession, deprecation and dispute suspend the card. When an accepted successor exists, a
 * draft bound to the next revision inherits the scheduling state so earlier practice is kept.
 */
export function onUnitLifecycleChange(
  card: LearningCardV2,
  change: UnitLifecycleChange,
): UnitLifecycleOutcome {
  if (change.status === 'accepted') {
    return { suspended: null, successorDraft: null };
  }
  const suspended: LearningCardV2 = {
    ...card,
    suspendedAt: card.suspendedAt ?? change.now.toISOString(),
  };
  if (change.successor === null) {
    return { suspended, successorDraft: null };
  }
  if (change.status !== 'superseded') {
    return { suspended, successorDraft: null };
  }
  if (change.successor.revision !== card.revision + 1) {
    return { suspended, successorDraft: null };
  }
  const front = activeRecallFront({
    scope: scopeOfFront(card.front),
    assertion: change.successor.assertion,
    target: change.successor.target,
  });
  if (!front.ok) {
    return { suspended, successorDraft: null };
  }
  return {
    suspended,
    successorDraft: {
      id: change.newId,
      unitKey: card.unitKey,
      revision: change.successor.revision,
      unitRevisionId: change.successor.unitRevisionId,
      studyProjectSlug: card.studyProjectSlug,
      front: front.value,
      back: change.successor.target,
      fsrsState: card.fsrsState,
      dueAt: card.dueAt,
      suspendedAt: null,
      successorOf: card.id,
    },
  };
}

/** Reschedules a card from a self-rating; only scheduling fields change. */
export function reviewCardV2(
  card: LearningCardV2,
  rating: CardRating,
  now: Date,
): Result<LearningCardV2, AppError> {
  if (card.suspendedAt !== null) {
    return err(appError('precondition_failed', 'suspended learning cards cannot be reviewed'));
  }
  const next = reviewCard(
    { unitId: card.unitKey, fsrsState: card.fsrsState, dueAt: card.dueAt },
    rating,
    now,
  );
  if (!next.ok) {
    return next;
  }
  return ok({ ...card, fsrsState: next.value.fsrsState, dueAt: next.value.dueAt });
}
