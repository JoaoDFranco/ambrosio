// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  canRetry,
  classifyOutcome,
  resolveUnknownOutcome,
  summariseWriteSequence,
  toProviderOperationState,
  type WriteStep,
} from './external-write';

describe('classifyOutcome and canRetry', () => {
  it('classifies a timeout after send as unknown and forbids retry until resolved', () => {
    const state = classifyOutcome({ kind: 'indeterminate', sent: true });
    expect(state).toBe('unknown');
    expect(canRetry(state)).toBe(false);
  });

  it('allows retry for pending and failed only', () => {
    expect(canRetry('pending')).toBe(true);
    expect(canRetry('failed')).toBe(true);
    expect(canRetry('in-flight')).toBe(false);
    expect(canRetry('succeeded')).toBe(false);
    expect(canRetry('unknown')).toBe(false);
  });
});

describe('resolveUnknownOutcome', () => {
  it('requires confirmation when lookup is found, allows retry when not_found, stays unknown when ambiguous', () => {
    const found = resolveUnknownOutcome('unknown', 'found');
    expect(found.ok).toBe(true);
    if (!found.ok) {
      return;
    }
    expect(found.value.next).toBe('succeeded');
    expect(found.value.needsConfirmation).toBe(true);

    const notFound = resolveUnknownOutcome('unknown', 'not_found');
    expect(notFound.ok).toBe(true);
    if (!notFound.ok) {
      return;
    }
    expect(notFound.value.next).toBe('failed');
    expect(notFound.value.retryAllowed).toBe(true);

    const ambiguous = resolveUnknownOutcome('unknown', 'ambiguous');
    expect(ambiguous.ok).toBe(true);
    if (!ambiguous.ok) {
      return;
    }
    expect(ambiguous.value.next).toBe('unknown');
    expect(ambiguous.value.needsConfirmation).toBe(true);
  });
});

describe('summariseWriteSequence', () => {
  it('stops at the first failed step and lists succeeded steps without compensating deletes', () => {
    const steps: readonly WriteStep[] = [
      { id: 's1', label: 'create', state: 'succeeded' },
      { id: 's2', label: 'link', state: 'succeeded' },
      { id: 's3', label: 'comment', state: 'failed' },
      { id: 's4', label: 'transition', state: 'pending' },
    ];
    const summary = summariseWriteSequence(steps);
    expect(summary.kind).toBe('stopped');
    if (summary.kind !== 'stopped') {
      return;
    }
    expect(summary.stoppedAtStepId).toBe('s3');
    expect(summary.reason).toBe('failed');
    expect(summary.succeededStepIds).toEqual(['s1', 's2']);
    expect(summary.compensatingDeletes).toEqual([]);
    expect(summary.cleanupChecklist.length).toBeGreaterThan(0);
  });

  it('stops at the first unknown step', () => {
    const steps: readonly WriteStep[] = [
      { id: 'a', label: 'a', state: 'succeeded' },
      { id: 'b', label: 'b', state: 'unknown' },
    ];
    const summary = summariseWriteSequence(steps);
    expect(summary.kind).toBe('stopped');
    if (summary.kind !== 'stopped') {
      return;
    }
    expect(summary.stoppedAtStepId).toBe('b');
    expect(summary.reason).toBe('unknown');
  });

  it('reports complete when every step succeeded', () => {
    const steps: readonly WriteStep[] = [
      { id: 's1', label: 'one', state: 'succeeded' },
      { id: 's2', label: 'two', state: 'succeeded' },
    ];
    const summary = summariseWriteSequence(steps);
    expect(summary).toEqual({ kind: 'complete', succeededStepIds: ['s1', 's2'] });
  });

  it('reports complete for an empty step list', () => {
    expect(summariseWriteSequence([])).toEqual({ kind: 'complete', succeededStepIds: [] });
  });

  it('stops at the first pending step after succeeded steps', () => {
    const steps: readonly WriteStep[] = [
      { id: 's1', label: 'create', state: 'succeeded' },
      { id: 's2', label: 'notify', state: 'pending' },
    ];
    const summary = summariseWriteSequence(steps);
    expect(summary.kind).toBe('stopped');
    if (summary.kind !== 'stopped') {
      return;
    }
    expect(summary.stoppedAtStepId).toBe('s2');
    expect(summary.reason).toBe('not_started');
    expect(summary.succeededStepIds).toEqual(['s1']);
    expect(summary.cleanupChecklist).toEqual(['Step "notify" has not run yet']);
  });

  it('stops at in-flight as an unknown outcome', () => {
    const steps: readonly WriteStep[] = [
      { id: 's1', label: 'create', state: 'succeeded' },
      { id: 's2', label: 'update', state: 'in-flight' },
      { id: 's3', label: 'later', state: 'succeeded' },
    ];
    const summary = summariseWriteSequence(steps);
    expect(summary.kind).toBe('stopped');
    if (summary.kind !== 'stopped') {
      return;
    }
    expect(summary.stoppedAtStepId).toBe('s2');
    expect(summary.reason).toBe('unknown');
    expect(summary.succeededStepIds).toEqual(['s1']);
  });
});

describe('toProviderOperationState', () => {
  it('maps unknown to in-flight with recovery confirmation and passes other states through', () => {
    expect(toProviderOperationState('unknown')).toEqual({
      state: 'in-flight',
      needsRecoveryConfirmation: true,
    });
    expect(toProviderOperationState('in-flight')).toEqual({
      state: 'in-flight',
      needsRecoveryConfirmation: false,
    });
    expect(toProviderOperationState('pending')).toEqual({
      state: 'pending',
      needsRecoveryConfirmation: false,
    });
    expect(toProviderOperationState('succeeded')).toEqual({
      state: 'succeeded',
      needsRecoveryConfirmation: false,
    });
    expect(toProviderOperationState('failed')).toEqual({
      state: 'failed',
      needsRecoveryConfirmation: false,
    });
  });
});

describe('classifyOutcome success and failure', () => {
  it('maps confirmed responses to succeeded and definitive client errors to failed', () => {
    expect(classifyOutcome({ kind: 'confirmed' })).toBe('succeeded');
    expect(classifyOutcome({ kind: 'rejected', statusCode: 400, beforeSideEffect: true })).toBe(
      'failed',
    );
    expect(classifyOutcome({ kind: 'indeterminate', sent: false })).toBe('failed');
  });
});
