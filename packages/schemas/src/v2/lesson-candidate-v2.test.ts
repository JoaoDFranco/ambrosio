// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import { LessonCandidateV2Schema } from './lesson-candidate-v2';

const candidate = {
  id: '018f1234-5678-7890-abcd-ef1234567890',
  trigger: 'a query fails on a missing partition filter',
  action: 'add the partition filter',
  observedOutcome: 'the query passes',
  limits: null,
  signalType: 'test',
  authorityClass: 'synthetic',
  workItemIds: [],
  positiveWorkItemIds: [],
  episodeIds: [],
  fromRetry: false,
  passedHeldOutEval: false,
  status: 'open',
  createdAt: '2026-01-01T00:00:00Z',
};

describe('LessonCandidateV2Schema', () => {
  it('accepts a synthetic open candidate', () => {
    expect(Value.Check(LessonCandidateV2Schema, candidate)).toBe(true);
  });

  it('rejects a non-synthetic authority class and unknown signal types', () => {
    expect(Value.Check(LessonCandidateV2Schema, { ...candidate, authorityClass: 'code' })).toBe(
      false,
    );
    expect(Value.Check(LessonCandidateV2Schema, { ...candidate, signalType: 'vibes' })).toBe(false);
  });
});
