// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  activeRecallFront,
  bindCard,
  onUnitLifecycleChange,
  reviewCardV2,
  type LearningCardV2,
} from './revision-bound-cards';

const now = new Date('2026-03-01T10:00:00.000Z');
const later = new Date('2026-03-05T10:00:00.000Z');

function bound(): LearningCardV2 {
  const result = bindCard({
    unitKey: 'billing/retries',
    revision: 2,
    unitRevisionId: '11111111-1111-4111-8111-111111111111',
    studyProjectSlug: 'billing',
    scope: 'Billing',
    assertion: 'Retries use exponential backoff',
    target: 'exponential backoff',
    now,
    id: '22222222-2222-4222-8222-222222222222',
  });
  if (!result.ok) {
    throw new Error('card did not bind');
  }
  return result.value;
}

describe('activeRecallFront', () => {
  it('blanks the target inside the scoped assertion', () => {
    const result = activeRecallFront({
      scope: 'Billing',
      assertion: 'Retries use exponential backoff',
      target: 'exponential backoff',
    });
    expect(result.ok && result.value).toBe('Billing: Retries use ____');
  });

  it('fails when the target does not occur in the assertion', () => {
    const result = activeRecallFront({ scope: 'Billing', assertion: 'Retries', target: 'jitter' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('fails for an empty target', () => {
    expect(activeRecallFront({ scope: 's', assertion: 'a', target: '' }).ok).toBe(false);
  });
});

describe('bindCard', () => {
  it('binds an unsuspended card with initial scheduling due at creation', () => {
    const card = bound();
    expect(card.back).toBe('exponential backoff');
    expect(card.revision).toBe(2);
    expect(card.suspendedAt).toBeNull();
    expect(card.successorOf).toBeNull();
    expect(card.dueAt).toBe(now.toISOString());
  });

  it('rejects a revision below one', () => {
    const result = bindCard({
      unitKey: 'k',
      revision: 0,
      unitRevisionId: 'r',
      studyProjectSlug: null,
      scope: 's',
      assertion: 'a b',
      target: 'b',
      now,
      id: 'i',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('onUnitLifecycleChange', () => {
  const successor = {
    revision: 3,
    unitRevisionId: '33333333-3333-4333-8333-333333333333',
    assertion: 'Retries use jittered backoff',
    target: 'jittered backoff',
  };

  it.each(['superseded', 'deprecated', 'disputed'] as const)(
    'suspends the card when the unit is %s',
    (status) => {
      const outcome = onUnitLifecycleChange(bound(), {
        status,
        successor: null,
        now: later,
        newId: 'new-id',
      });
      expect(outcome.suspended?.suspendedAt).toBe(later.toISOString());
      expect(outcome.successorDraft).toBeNull();
    },
  );

  it('drafts a successor that keeps the scheduling state and binds the next revision', () => {
    const reviewed = reviewCardV2(bound(), 'good', later);
    if (!reviewed.ok) {
      throw new Error('review failed');
    }
    const outcome = onUnitLifecycleChange(reviewed.value, {
      status: 'superseded',
      successor,
      now: later,
      newId: 'new-id',
    });
    expect(outcome.successorDraft).toMatchObject({
      id: 'new-id',
      revision: 3,
      unitRevisionId: successor.unitRevisionId,
      front: 'Billing: Retries use ____',
      back: 'jittered backoff',
      suspendedAt: null,
      successorOf: reviewed.value.id,
      dueAt: reviewed.value.dueAt,
    });
    expect(outcome.successorDraft?.fsrsState).toEqual(reviewed.value.fsrsState);
  });

  it('drafts nothing when the successor assertion lacks the target', () => {
    const outcome = onUnitLifecycleChange(bound(), {
      status: 'superseded',
      successor: { ...successor, target: 'missing text' },
      now: later,
      newId: 'new-id',
    });
    expect(outcome.suspended).not.toBeNull();
    expect(outcome.successorDraft).toBeNull();
  });

  it('leaves the card alone when the unit is accepted', () => {
    expect(
      onUnitLifecycleChange(bound(), {
        status: 'accepted',
        successor: null,
        now: later,
        newId: 'n',
      }),
    ).toEqual({ suspended: null, successorDraft: null });
  });
});

describe('reviewCardV2', () => {
  it('changes only scheduling fields', () => {
    const card = bound();
    const result = reviewCardV2(card, 'good', later);
    if (!result.ok) {
      throw new Error('review failed');
    }
    expect(result.value.front).toBe(card.front);
    expect(result.value.unitRevisionId).toBe(card.unitRevisionId);
    expect(result.value.fsrsState.reps).toBe(1);
    expect(new Date(result.value.dueAt).getTime()).toBeGreaterThan(later.getTime());
  });

  it('rejects review of a suspended card', () => {
    const outcome = onUnitLifecycleChange(bound(), {
      status: 'deprecated',
      successor: null,
      now: later,
      newId: 'n',
    });
    if (outcome.suspended === null) {
      throw new Error('card was not suspended');
    }
    const result = reviewCardV2(outcome.suspended, 'good', later);
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });
});
