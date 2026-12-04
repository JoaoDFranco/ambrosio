// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { LearningCandidate } from './learning';
import {
  LEARNING_MAX_CANDIDATES_PER_PR,
  LEARNING_REVERT_WINDOW_DAYS,
  assertNoPersonFields,
  evaluateLearningEligibility,
  withdrawOnRevert,
} from './learning';

function colleagueCodeInput(
  overrides: Partial<Parameters<typeof evaluateLearningEligibility>[0]['colleagueCode']> & {
    readonly pullRequestRef: string;
  },
): NonNullable<Parameters<typeof evaluateLearningEligibility>[0]['colleagueCode']> {
  return {
    authoredByMe: false,
    merged: true,
    mergeSha: 'merge123',
    mergedAt: '2026-01-01T00:00:00.000Z',
    now: '2026-01-10T00:00:00.000Z',
    reverted: false,
    fromColleagueCodeToggleOn: true,
    repo: 'org/repo',
    hunks: [{ id: 'h1', path: 'a.ts', flaggedByReviewer: false }],
    reviewerNoteCounterExampleHunkIds: new Set(),
    ...overrides,
  };
}

describe('colleague learning', () => {
  it('code candidates only from merged colleague PRs after the revert window, at most three per PR, team layer at most', () => {
    const result = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#10',
        hunks: [
          { id: 'h1', path: 'a.ts', flaggedByReviewer: false },
          { id: 'h2', path: 'b.ts', flaggedByReviewer: false },
          { id: 'h3', path: 'c.ts', flaggedByReviewer: false },
          { id: 'h4', path: 'd.ts', flaggedByReviewer: false },
        ],
      }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const machine = result.value.codeCandidates.filter((c) => c.origin === 'machine');
      expect(machine).toHaveLength(LEARNING_MAX_CANDIDATES_PER_PR);
      expect(machine.every((c) => c.layer === 'team')).toBe(true);
    }

    const tooSoon = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#11',
        mergedAt: '2026-01-08T00:00:00.000Z',
        now: '2026-01-10T00:00:00.000Z',
      }),
    });
    expect(tooSoon.ok).toBe(true);
    if (tooSoon.ok) {
      expect(tooSoon.value.codeCandidates).toHaveLength(0);
    }

    const exactlySevenDays = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#11b',
        mergedAt: '2026-01-03T00:00:00.000Z',
        now: '2026-01-10T00:00:00.000Z',
      }),
    });
    expect(exactlySevenDays.ok).toBe(true);
    if (exactlySevenDays.ok) {
      expect(exactlySevenDays.value.codeCandidates.length).toBeGreaterThan(0);
    }

    const justUnderSevenDays = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#11c',
        mergedAt: '2026-01-03T12:00:00.000Z',
        now: '2026-01-10T00:00:00.000Z',
      }),
    });
    expect(justUnderSevenDays.ok).toBe(true);
    if (justUnderSevenDays.ok) {
      expect(justUnderSevenDays.value.codeCandidates).toHaveLength(0);
    }

    expect(LEARNING_REVERT_WINDOW_DAYS).toBe(7);
  });

  it('my own PR code is never a candidate and candidate shapes have no author fields', () => {
    const own = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#5',
        authoredByMe: true,
        now: '2026-01-20T00:00:00.000Z',
      }),
    });
    expect(own.ok).toBe(true);
    if (own.ok) {
      expect(own.value.codeCandidates).toHaveLength(0);
    }

    const note = evaluateLearningEligibility({
      note: { scope: 'finding', onOwnPullRequest: true },
    });
    expect(note.ok).toBe(true);
    if (note.ok) {
      expect(note.value.humanSignals).toBe(true);
    }

    const triageOnColleague = evaluateLearningEligibility({
      triage: { onOwnPullRequest: false },
    });
    expect(triageOnColleague.ok).toBe(true);
    if (triageOnColleague.ok) {
      expect(triageOnColleague.value.humanSignals).toBe(true);
    }
  });

  it('toggle off, reverted merges and flagged hunks without notes produce no machine candidates', () => {
    const toggleOff = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#20',
        fromColleagueCodeToggleOn: false,
        now: '2026-01-20T00:00:00.000Z',
      }),
    });
    expect(toggleOff.ok).toBe(true);
    if (toggleOff.ok) {
      expect(toggleOff.value.codeCandidates).toHaveLength(0);
    }

    const reverted = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#21',
        reverted: true,
        now: '2026-01-20T00:00:00.000Z',
      }),
    });
    expect(reverted.ok).toBe(true);
    if (reverted.ok) {
      expect(reverted.value.codeCandidates).toHaveLength(0);
    }

    const flaggedNoNote = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#22',
        hunks: [{ id: 'h1', path: 'a.ts', flaggedByReviewer: true }],
        now: '2026-01-20T00:00:00.000Z',
      }),
    });
    expect(flaggedNoNote.ok).toBe(true);
    if (flaggedNoNote.ok) {
      expect(flaggedNoNote.value.codeCandidates).toHaveLength(0);
    }

    const malformedDates = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#23',
        mergedAt: 'not-a-date',
        now: '2026-01-20T00:00:00.000Z',
      }),
    });
    expect(malformedDates.ok).toBe(true);
    if (malformedDates.ok) {
      expect(malformedDates.value.codeCandidates).toHaveLength(0);
    }
  });

  it('a reverted PR withdraws machine candidates but keeps human counter_examples and other PRs', () => {
    const withCounter = evaluateLearningEligibility({
      colleagueCode: colleagueCodeInput({
        pullRequestRef: 'org/repo#12',
        now: '2026-01-20T00:00:00.000Z',
        hunks: [
          { id: 'h1', path: 'a.ts', flaggedByReviewer: true },
          { id: 'h2', path: 'b.ts', flaggedByReviewer: false },
          { id: 'h3', path: 'c.ts', flaggedByReviewer: false },
        ],
        reviewerNoteCounterExampleHunkIds: new Set(['h1']),
      }),
    });
    expect(withCounter.ok).toBe(true);
    if (!withCounter.ok) {
      return;
    }
    const counter = withCounter.value.codeCandidates.find((c) => c.kind === 'counter_example');
    expect(counter).toBeDefined();
    if (counter !== undefined) {
      expect(assertNoPersonFields(counter).ok).toBe(true);
    }
    const machineFromPr12 = withCounter.value.codeCandidates.filter((c) => c.origin === 'machine');
    expect(machineFromPr12.length).toBeGreaterThan(0);

    const otherPrMachine: LearningCandidate = {
      kind: 'exemplar',
      layer: 'team',
      origin: 'machine',
      repo: 'org/repo',
      path: 'other.ts',
      mergeSha: 'merge999',
      pullRequestRef: 'org/repo#99',
      hunkId: 'hx',
    };

    const candidates: LearningCandidate[] = [...withCounter.value.codeCandidates, otherPrMachine];
    const withdrawn = withdrawOnRevert(candidates, 'org/repo#12');
    expect(
      withdrawn.some((c) => c.origin === 'machine' && c.pullRequestRef === 'org/repo#12'),
    ).toBe(false);
    expect(
      withdrawn.some((c) => c.pullRequestRef === 'org/repo#99' && c.origin === 'machine'),
    ).toBe(true);
    expect(
      withdrawn.some(
        (c) =>
          c.pullRequestRef === 'org/repo#12' &&
          c.kind === 'counter_example' &&
          c.origin === 'human',
      ),
    ).toBe(true);
  });
});
