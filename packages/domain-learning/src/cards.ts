// SPDX-License-Identifier: Apache-2.0
// Spaced-repetition learning cards scheduled with FSRS.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { createEmptyCard, fsrs, generatorParameters, Rating, type Card, type Grade } from 'ts-fsrs';

function compareCodeUnits(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) {
      return difference;
    }
  }
  return left.length - right.length;
}

export const CARD_RATINGS = ['again', 'hard', 'good', 'easy'] as const;
export type CardRating = (typeof CARD_RATINGS)[number];

/** Minimum importance for scheduling when the unit sits in an active domain and is not learn-marked. */
export const CARD_IMPORTANCE_THRESHOLD = 0.65;

export type CardUnitSnapshot = {
  readonly unitId: string;
  readonly learnMarked: boolean;
  readonly importance: number;
  readonly domainKey: string;
};

export type LearningCard = {
  readonly unitId: string;
  readonly fsrsState: FsrsState;
  readonly dueAt: string;
};

export type FsrsState = {
  readonly due: string;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsed_days: number;
  readonly scheduled_days: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly last_review?: string;
};

// ts-fsrs default parameters except fuzz disabled so scheduling stays deterministic in tests.
const FSRS = fsrs(generatorParameters({ enable_fuzz: false }));

const FSRS_STATE_VALUES = new Set([0, 1, 2, 3]);

function cardToState(card: Card): FsrsState {
  const state: FsrsState = {
    due: card.due.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
  };
  if (card.last_review !== undefined) {
    return { ...state, last_review: card.last_review.toISOString() };
  }
  return state;
}

function stateToCard(state: FsrsState): Result<Card, AppError> {
  if (!isFsrsState(state)) {
    return err(appError('validation_failed', 'learning card fsrs state has invalid shape'));
  }
  const due = new Date(state.due);
  if (Number.isNaN(due.getTime())) {
    return err(appError('validation_failed', 'learning card due date is invalid'));
  }
  const lastReview =
    state.last_review === undefined
      ? undefined
      : (() => {
          const parsed = new Date(state.last_review);
          if (Number.isNaN(parsed.getTime())) {
            return null;
          }
          return parsed;
        })();
  if (lastReview === null) {
    return err(appError('validation_failed', 'learning card last review date is invalid'));
  }
  return ok({
    due,
    stability: state.stability,
    difficulty: state.difficulty,
    elapsed_days: state.elapsed_days,
    scheduled_days: state.scheduled_days,
    reps: state.reps,
    lapses: state.lapses,
    state: state.state,
    ...(lastReview !== undefined ? { last_review: lastReview } : {}),
  });
}

function isFsrsState(value: unknown): value is FsrsState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.due === 'string' &&
    Number.isFinite(record.stability) &&
    Number.isFinite(record.difficulty) &&
    Number.isFinite(record.elapsed_days) &&
    Number.isFinite(record.scheduled_days) &&
    Number.isFinite(record.reps) &&
    Number.isFinite(record.lapses) &&
    typeof record.state === 'number' &&
    Number.isFinite(record.state) &&
    FSRS_STATE_VALUES.has(record.state) &&
    (record.last_review === undefined || typeof record.last_review === 'string')
  );
}

export function isCardEligible(
  unit: CardUnitSnapshot,
  activeDomainKeys: readonly string[],
): boolean {
  if (unit.learnMarked) {
    return true;
  }
  if (!activeDomainKeys.includes(unit.domainKey)) {
    return false;
  }
  return unit.importance >= CARD_IMPORTANCE_THRESHOLD;
}

export function createCard(unitId: string, now: Date): Result<LearningCard, AppError> {
  if (unitId.length === 0) {
    return err(appError('validation_failed', 'learning card unit id is required'));
  }
  const empty = createEmptyCard(now);
  const fsrsState = cardToState(empty);
  return ok({
    unitId,
    fsrsState,
    dueAt: fsrsState.due,
  });
}

function ratingToFsrs(rating: CardRating): Grade {
  switch (rating) {
    case 'again':
      return Rating.Again;
    case 'hard':
      return Rating.Hard;
    case 'good':
      return Rating.Good;
    case 'easy':
      return Rating.Easy;
    default:
      return assertNever(rating);
  }
}

export function reviewCard(
  card: LearningCard,
  rating: CardRating,
  now: Date,
): Result<Pick<LearningCard, 'fsrsState' | 'dueAt'>, AppError> {
  if (!CARD_RATINGS.includes(rating)) {
    return err(appError('validation_failed', 'learning card rating is not recognized'));
  }
  const parsed = stateToCard(card.fsrsState);
  if (!parsed.ok) {
    return parsed;
  }
  const grade = ratingToFsrs(rating);
  const { card: next } = FSRS.next(parsed.value, now, grade);
  const dueAt = next.due.toISOString();
  if (next.due.getTime() <= now.getTime()) {
    return err(appError('validation_failed', 'learning card due date must be after review time'));
  }
  return ok({
    fsrsState: cardToState(next),
    dueAt,
  });
}

export function selectDueCards(
  cards: readonly LearningCard[],
  now: Date,
  limit: number,
): Result<readonly LearningCard[], AppError> {
  if (limit < 0 || !Number.isInteger(limit)) {
    return err(appError('validation_failed', 'learning card limit must be a non-negative integer'));
  }
  for (const card of cards) {
    if (!isFsrsState(card.fsrsState)) {
      return err(appError('validation_failed', 'learning card fsrs state has invalid shape'));
    }
    if (Number.isNaN(new Date(card.dueAt).getTime())) {
      return err(appError('validation_failed', 'learning card due date is invalid'));
    }
  }
  const due = cards
    .filter((card) => new Date(card.dueAt).getTime() <= now.getTime())
    .sort((left, right) => {
      const dueCompare = new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime();
      if (dueCompare !== 0) {
        return dueCompare;
      }
      return compareCodeUnits(left.unitId, right.unitId);
    });
  return ok(due.slice(0, limit));
}
