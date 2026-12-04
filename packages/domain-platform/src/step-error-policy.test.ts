// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DREAM_STEPS,
  DREAM_STEP_POLICIES,
  INGEST_STEPS,
  INGEST_STEP_POLICIES,
  assertAllStepsDeclared,
  defineStepRegistry,
  onStepFailure,
} from './step-error-policy';

describe('step registries', () => {
  it('declares a policy for every ingest and dream step', () => {
    expect(assertAllStepsDeclared(INGEST_STEP_POLICIES, INGEST_STEPS).ok).toBe(true);
    expect(assertAllStepsDeclared(DREAM_STEP_POLICIES, DREAM_STEPS).ok).toBe(true);
  });

  it('names the dream stages in pipeline order', () => {
    expect(DREAM_STEPS).toEqual([
      'snapshot',
      'graph_lint_cluster',
      'independent_recurrence',
      'candidate_extraction_merge',
      'update_classification',
      'held_out_replay_summary',
      'morning_triage',
    ]);
    expect(Object.keys(DREAM_STEP_POLICIES)).toEqual([...DREAM_STEPS]);
  });

  it('reports undeclared steps as an invariant violation listing their names', () => {
    const result = assertAllStepsDeclared({ a: { mode: 'fail' } }, ['a', 'b', 'c']);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
      expect(result.error.message).toContain('b, c');
    }
  });

  it('rejects a backoff that is fractional or out of range', () => {
    const bad = (backoffMs: number) =>
      defineStepRegistry({ s: { mode: 'retry', maxAttempts: 2, backoffMs } }).ok;
    expect(bad(1.5)).toBe(false);
    expect(bad(-1)).toBe(false);
    expect(bad(600_001)).toBe(false);
    expect(bad(0)).toBe(true);
    expect(bad(600_000)).toBe(true);
  });
});

describe('onStepFailure', () => {
  const retry = { mode: 'retry', maxAttempts: 3, backoffMs: 100 } as const;

  it('doubles the delay per attempt and fails when attempts are used up', () => {
    expect(onStepFailure(retry, 's', 1, 'boom')).toEqual({
      kind: 'retry',
      delayMs: 100,
      attempt: 2,
    });
    expect(onStepFailure(retry, 's', 2, 'boom')).toEqual({
      kind: 'retry',
      delayMs: 200,
      attempt: 3,
    });
    expect(onStepFailure(retry, 's', 3, 'boom')).toEqual({ kind: 'fail' });
  });

  it('fails immediately under the fail policy', () => {
    expect(onStepFailure({ mode: 'fail' }, 's', 1, 'boom')).toEqual({ kind: 'fail' });
  });

  it('skips with a digest entry under skip_and_report', () => {
    expect(onStepFailure({ mode: 'skip_and_report' }, 'link', 1, 'no target')).toEqual({
      kind: 'skip',
      digestEntry: { step: 'link', reason: 'no target' },
    });
  });

  it('retries classification and summary verification instead of skipping them', () => {
    expect(INGEST_STEP_POLICIES.link.mode).toBe('retry');
    expect(DREAM_STEP_POLICIES.held_out_replay_summary.mode).toBe('retry');
    expect(DREAM_STEP_POLICIES.morning_triage.mode).toBe('skip_and_report');
  });
});
