// SPDX-License-Identifier: Apache-2.0
import { type Clock } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { decideGate, requestGate } from './gate';

function fixedClock(iso: string): Clock {
  const now = new Date(iso);
  return { now: (): Date => now };
}

describe('requestGate and decideGate', () => {
  it('emits gate.requested and gate.decided when a human approves', () => {
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const requested = requestGate(
      {
        id: 'gate-1',
        runId: 'run-1',
        stepId: 'approve-plan',
        kind: 'plan_approval',
      },
      clock,
      'system',
    );
    expect(requested.ok).toBe(true);
    if (!requested.ok) {
      return;
    }
    expect(requested.value.event.type).toBe('gate.requested');

    const decided = decideGate(
      requested.value.gate,
      'approved',
      { actor: 'user:me', comment: 'looks good', approvalId: null },
      clock,
    );
    expect(decided.ok).toBe(true);
    if (!decided.ok) {
      return;
    }
    expect(decided.value.event.type).toBe('gate.decided');
    expect(decided.value.gate.status).toBe('approved');
  });

  it('forbids an agent actor and rejects a second decision', () => {
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const requested = requestGate(
      {
        id: 'gate-2',
        runId: 'run-1',
        stepId: 'approve-pr',
        kind: 'pr_open',
      },
      clock,
      'system',
    );
    expect(requested.ok).toBe(true);
    if (!requested.ok) {
      return;
    }

    const agentAttempt = decideGate(
      requested.value.gate,
      'approved',
      { actor: 'agent:implementer', comment: null, approvalId: null },
      clock,
    );
    expect(agentAttempt.ok).toBe(false);
    if (!agentAttempt.ok) {
      expect(agentAttempt.error.code).toBe('forbidden');
    }

    const human = decideGate(
      requested.value.gate,
      'approved',
      { actor: 'user:me', comment: null, approvalId: null },
      clock,
    );
    expect(human.ok).toBe(true);
    if (!human.ok) {
      return;
    }

    const again = decideGate(
      human.value.gate,
      'rejected',
      { actor: 'user:me', comment: 'too late', approvalId: null },
      clock,
    );
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('conflict');
    }
  });

  it('forbids run-prefixed and system actors case-insensitively and stale gates cannot be decided', () => {
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const requested = requestGate(
      {
        id: 'gate-3',
        runId: 'run-1',
        stepId: 'approve-plan',
        kind: 'plan_approval',
      },
      clock,
      'system',
    );
    expect(requested.ok).toBe(true);
    if (!requested.ok) {
      return;
    }

    const runActor = decideGate(
      requested.value.gate,
      'approved',
      { actor: 'Run:runner', comment: null, approvalId: null },
      clock,
    );
    expect(runActor.ok).toBe(false);
    if (!runActor.ok) {
      expect(runActor.error.code).toBe('forbidden');
    }

    const systemActor = decideGate(
      requested.value.gate,
      'approved',
      { actor: 'system', comment: null, approvalId: null },
      clock,
    );
    expect(systemActor.ok).toBe(false);
    if (!systemActor.ok) {
      expect(systemActor.error.code).toBe('forbidden');
    }

    const emptyActor = decideGate(
      requested.value.gate,
      'approved',
      { actor: '   ', comment: null, approvalId: null },
      clock,
    );
    expect(emptyActor.ok).toBe(false);

    const staleGate = { ...requested.value.gate, status: 'stale' as const };
    const staleDecision = decideGate(
      staleGate,
      'approved',
      { actor: 'user:me', comment: null, approvalId: null },
      clock,
    );
    expect(staleDecision.ok).toBe(false);
    if (!staleDecision.ok) {
      expect(staleDecision.error.code).toBe('precondition_failed');
    }
  });
});
