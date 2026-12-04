// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import { CARD_MODES, LearningCardV2Schema } from './learning-card-v2';

const card = {
  id: '11111111-1111-4111-8111-111111111111',
  unitKey: 'billing/retries',
  revision: 1,
  unitRevisionId: '22222222-2222-4222-8222-222222222222',
  studyProjectSlug: null,
  front: 'Billing: Retries use ____',
  back: 'exponential backoff',
  fsrsState: {
    due: '2026-03-01T10:00:00.000Z',
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    state: 0,
  },
  dueAt: '2026-03-01T10:00:00.000Z',
  suspendedAt: null,
  successorOf: null,
};

describe('LearningCardV2Schema', () => {
  it('accepts a bound card', () => {
    expect(Value.Check(LearningCardV2Schema, card)).toBe(true);
  });

  it('rejects revision zero and unknown fields', () => {
    expect(Value.Check(LearningCardV2Schema, { ...card, revision: 0 })).toBe(false);
    expect(Value.Check(LearningCardV2Schema, { ...card, extra: true })).toBe(false);
  });

  it('offers active recall as the only card mode', () => {
    expect(CARD_MODES).toEqual(['active-recall']);
  });
});
