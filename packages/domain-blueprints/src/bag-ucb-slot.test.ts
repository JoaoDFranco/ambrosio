// SPDX-License-Identifier: Apache-2.0
import { sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  selectExplorationReference,
  type ExplorationCandidate,
  type ExplorationInput,
} from './bag-ucb-slot';

function candidate(
  refId: string,
  overrides: Partial<ExplorationCandidate> = {},
): ExplorationCandidate {
  return { refId, weight: 0.5, n: 4, tokens: 50, relevant: true, confirmed: true, ...overrides };
}

function input(
  candidates: readonly ExplorationCandidate[],
  overrides: Partial<ExplorationInput> = {},
): ExplorationInput {
  return {
    candidates,
    selectedIds: new Set<string>(),
    t: 20,
    budgetTokens: 1000,
    share: 0.1,
    workItemId: 'work-1',
    scopeLocked: false,
    highRisk: false,
    ...overrides,
  };
}

describe('selectExplorationReference', () => {
  it('prefers a reference that has never been tried', () => {
    const pick = selectExplorationReference(
      input([candidate('a', { weight: 0.95, n: 1 }), candidate('b', { weight: 0.1, n: 0 })]),
    );
    expect(pick?.refId).toBe('b');
  });

  it('scores by weight plus an exploration bonus', () => {
    const pick = selectExplorationReference(
      input([candidate('a', { weight: 0.5, n: 2 }), candidate('b', { weight: 0.5, n: 10 })]),
    );
    expect(pick?.refId).toBe('a');
    expect(pick?.score).toBeCloseTo(0.5 + 0.5 * Math.sqrt(Math.log(20) / 2), 12);
  });

  it('breaks ties by the hash of work item and reference', () => {
    const ids = ['x', 'y', 'z'];
    const expected = [...ids].sort((left, right) => {
      const l = sha256Hex(`work-1:${left}`);
      const r = sha256Hex(`work-1:${right}`);
      return l < r ? -1 : l > r ? 1 : 0;
    })[0];
    const pick = selectExplorationReference(input(ids.map((id) => candidate(id))));
    expect(pick?.refId).toBe(expected);
  });

  it('returns nothing when the scope is locked or the work is high risk', () => {
    expect(selectExplorationReference(input([candidate('a')], { scopeLocked: true }))).toBeNull();
    expect(selectExplorationReference(input([candidate('a')], { highRisk: true }))).toBeNull();
  });

  it('respects the slot budget', () => {
    const tooBig = candidate('big', { tokens: 101 });
    expect(selectExplorationReference(input([tooBig]))).toBeNull();
    expect(selectExplorationReference(input([candidate('fits', { tokens: 100 })]))?.refId).toBe(
      'fits',
    );
  });

  it('skips references that are irrelevant, unconfirmed or already selected', () => {
    const pick = selectExplorationReference(
      input(
        [
          candidate('irrelevant', { relevant: false }),
          candidate('unconfirmed', { confirmed: false }),
          candidate('taken'),
          candidate('free'),
        ],
        { selectedIds: new Set(['taken']) },
      ),
    );
    expect(pick?.refId).toBe('free');
  });

  it('returns nothing without candidates', () => {
    expect(selectExplorationReference(input([]))).toBeNull();
  });
});
