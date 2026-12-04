// SPDX-License-Identifier: Apache-2.0
import { isErr, isOk } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  CARD_IMPORTANCE_THRESHOLD,
  createCard,
  isCardEligible,
  reviewCard,
  selectDueCards,
  type CardUnitSnapshot,
  type LearningCard,
} from './cards';

const activeDomains = ['platform', 'learning'];

function learnUnit(id: string): CardUnitSnapshot {
  return {
    unitId: id,
    learnMarked: true,
    importance: 0.1,
    domainKey: 'other',
  };
}

function importantUnit(id: string, importance = CARD_IMPORTANCE_THRESHOLD): CardUnitSnapshot {
  return {
    unitId: id,
    learnMarked: false,
    importance,
    domainKey: 'platform',
  };
}

describe('createCard eligibility', () => {
  it('creates a due card for a learn-marked unit and rejects ineligible units via isCardEligible', () => {
    const unit = learnUnit('topic/learn@r1');
    expect(isCardEligible(unit, activeDomains)).toBe(true);
    const created = createCard(unit.unitId, new Date('2026-03-01T09:00:00.000Z'));
    expect(isOk(created)).toBe(true);
    if (!isOk(created)) {
      return;
    }
    expect(created.value.unitId).toBe('topic/learn@r1');
    expect(created.value.dueAt.length).toBeGreaterThan(0);

    const lowImportance: CardUnitSnapshot = {
      unitId: 'topic/low@r1',
      learnMarked: false,
      importance: CARD_IMPORTANCE_THRESHOLD - 0.01,
      domainKey: 'platform',
    };
    expect(isCardEligible(lowImportance, activeDomains)).toBe(false);
    expect(isCardEligible(importantUnit('topic/high@r1'), activeDomains)).toBe(true);
  });
});

describe('reviewCard scheduling', () => {
  it('moves dueAt forward for each rating without fuzz and keeps easy after good', () => {
    const now = new Date('2026-03-01T09:00:00.000Z');
    const created = createCard('topic/review@r1', now);
    expect(isOk(created)).toBe(true);
    if (!isOk(created)) {
      return;
    }

    const ratings = ['again', 'hard', 'good', 'easy'] as const;
    const dueByRating = new Map<string, string>();
    for (const rating of ratings) {
      const card: LearningCard = {
        unitId: created.value.unitId,
        fsrsState: created.value.fsrsState,
        dueAt: created.value.dueAt,
      };
      const reviewed = reviewCard(card, rating, now);
      expect(isOk(reviewed)).toBe(true);
      if (!isOk(reviewed)) {
        return;
      }
      dueByRating.set(rating, reviewed.value.dueAt);
      expect(new Date(reviewed.value.dueAt).getTime()).toBeGreaterThan(now.getTime());
    }

    const goodDue = dueByRating.get('good');
    const easyDue = dueByRating.get('easy');
    expect(goodDue).toBeDefined();
    expect(easyDue).toBeDefined();
    if (goodDue === undefined || easyDue === undefined) {
      return;
    }
    expect(new Date(easyDue).getTime()).toBeGreaterThanOrEqual(new Date(goodDue).getTime());

    const repeatGood = reviewCard(
      {
        unitId: created.value.unitId,
        fsrsState: created.value.fsrsState,
        dueAt: created.value.dueAt,
      },
      'good',
      now,
    );
    expect(isOk(repeatGood)).toBe(true);
    if (!isOk(repeatGood)) {
      return;
    }
    const repeatGoodAgain = reviewCard(
      {
        unitId: created.value.unitId,
        fsrsState: created.value.fsrsState,
        dueAt: created.value.dueAt,
      },
      'good',
      now,
    );
    expect(isOk(repeatGoodAgain)).toBe(true);
    if (!isOk(repeatGoodAgain)) {
      return;
    }
    expect(repeatGood.value.dueAt).toBe(repeatGoodAgain.value.dueAt);
  });
});

describe('selectDueCards', () => {
  it('orders by dueAt then unit id and respects the limit', () => {
    const now = new Date('2026-03-02T12:00:00.000Z');
    const cards: LearningCard[] = [
      {
        unitId: 'b-unit',
        dueAt: '2026-03-02T11:00:00.000Z',
        fsrsState: {
          due: '2026-03-02T11:00:00.000Z',
          stability: 1,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 0,
          reps: 0,
          lapses: 0,
          state: 0,
        },
      },
      {
        unitId: 'a-unit',
        dueAt: '2026-03-02T11:00:00.000Z',
        fsrsState: {
          due: '2026-03-02T11:00:00.000Z',
          stability: 1,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 0,
          reps: 0,
          lapses: 0,
          state: 0,
        },
      },
      {
        unitId: 'future',
        dueAt: '2026-03-03T11:00:00.000Z',
        fsrsState: {
          due: '2026-03-03T11:00:00.000Z',
          stability: 1,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 0,
          reps: 0,
          lapses: 0,
          state: 0,
        },
      },
    ];
    const selected = selectDueCards(cards, now, 1);
    expect(isOk(selected)).toBe(true);
    if (!isOk(selected)) {
      return;
    }
    expect(selected.value).toHaveLength(1);
    expect(selected.value[0]?.unitId).toBe('a-unit');
  });

  it('returns validation_failed when a card due date string is not parseable', () => {
    const result = selectDueCards(
      [
        {
          unitId: 'broken-due',
          dueAt: 'not-a-date',
          fsrsState: {
            due: '2026-03-02T11:00:00.000Z',
            stability: 1,
            difficulty: 5,
            elapsed_days: 0,
            scheduled_days: 0,
            reps: 0,
            lapses: 0,
            state: 0,
          },
        },
      ],
      new Date('2026-03-02T12:00:00.000Z'),
      5,
    );
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('returns validation_failed for invalid fsrs state', () => {
    const result = selectDueCards(
      [
        {
          unitId: 'broken',
          dueAt: '2026-03-02T11:00:00.000Z',
          fsrsState: { broken: true } as unknown as LearningCard['fsrsState'],
        },
      ],
      new Date('2026-03-02T12:00:00.000Z'),
      5,
    );
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');

    const invalidState = reviewCard(
      {
        unitId: 'topic/x@r1',
        dueAt: '2026-03-02T11:00:00.000Z',
        fsrsState: { invalid: true } as unknown as LearningCard['fsrsState'],
      },
      'good',
      new Date('2026-03-02T12:00:00.000Z'),
    );
    expect(isErr(invalidState)).toBe(true);
    if (!isErr(invalidState)) {
      return;
    }
    expect(invalidState.error.code).toBe('validation_failed');

    const invalidRating = reviewCard(
      {
        unitId: 'topic/x@r1',
        dueAt: '2026-03-02T11:00:00.000Z',
        fsrsState: {
          due: '2026-03-02T11:00:00.000Z',
          stability: 1,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 0,
          reps: 0,
          lapses: 0,
          state: 0,
        },
      },
      'invalid' as 'good',
      new Date('2026-03-02T12:00:00.000Z'),
    );
    expect(isErr(invalidRating)).toBe(true);
    if (!isErr(invalidRating)) {
      return;
    }
    expect(invalidRating.error.code).toBe('validation_failed');
  });
});
