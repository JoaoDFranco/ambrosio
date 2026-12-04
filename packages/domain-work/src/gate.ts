// SPDX-License-Identifier: Apache-2.0
// Human gate requests and decisions; agents cannot approve their own gates.

import {
  appError,
  assertNever,
  createEvent,
  err,
  ok,
  type AppError,
  type Clock,
  type DomainEvent,
  type Result,
} from '@ambrosio/kernel';

export const GATE_STATUSES = ['pending', 'approved', 'rejected', 'stale'] as const;

export type GateStatus = (typeof GATE_STATUSES)[number];

export const GATE_KINDS = [
  'spec_confirmation',
  'plan_approval',
  'plan_amendment',
  'pr_open',
  'external_write',
  'learning_approval',
] as const;

export type GateKind = (typeof GATE_KINDS)[number];

export const MANDATORY_GATE_KINDS = [
  'spec_confirmation',
  'plan_approval',
  'pr_open',
  'external_write',
  'learning_approval',
] as const;

export type MandatoryGateKind = (typeof MANDATORY_GATE_KINDS)[number];

export type Gate = {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly kind: GateKind;
  readonly status: GateStatus;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly comment: string | null;
  readonly approvalId: string | null;
  readonly createdAt: Date;
};

export type GateMutation = {
  readonly gate: Gate;
  readonly event: DomainEvent;
};

export type GateDecision = 'approved' | 'rejected';

function cloneGate(gate: Gate, patch: Partial<Gate>): Gate {
  return { ...gate, ...patch };
}

function isAutomatedActor(actor: string): boolean {
  const trimmed = actor.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const normalized = trimmed.toLowerCase();
  return (
    normalized === 'system' ||
    normalized.startsWith('system:') ||
    normalized.startsWith('run:') ||
    normalized.startsWith('agent:')
  );
}

/** Creates a pending gate and emits gate.requested. */
export function requestGate(
  input: {
    readonly id: string;
    readonly runId: string;
    readonly stepId: string;
    readonly kind: GateKind;
  },
  clock: Clock,
  actor: string,
): Result<GateMutation, AppError> {
  const createdAt = clock.now();
  const gate: Gate = {
    id: input.id,
    runId: input.runId,
    stepId: input.stepId,
    kind: input.kind,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    comment: null,
    approvalId: null,
    createdAt,
  };
  const event = createEvent(
    {
      type: 'gate.requested',
      aggregate: 'run',
      aggregateId: input.runId,
      payload: {
        gateId: gate.id,
        stepId: gate.stepId,
        kind: gate.kind,
      },
      actor,
    },
    clock,
  );
  return ok({ gate, event });
}

/** Records a human decision and emits gate.decided. */
export function decideGate(
  gate: Gate,
  decision: GateDecision,
  input: {
    readonly actor: string;
    readonly comment: string | null;
    readonly approvalId: string | null;
  },
  clock: Clock,
): Result<GateMutation, AppError> {
  if (gate.status === 'stale') {
    return err(appError('precondition_failed', 'stale gate cannot be decided'));
  }
  if (gate.status !== 'pending') {
    return err(appError('conflict', 'gate is already decided'));
  }
  const actor = input.actor.trim();
  if (actor.length === 0) {
    return err(appError('forbidden', 'gate decision requires a human actor'));
  }
  if (isAutomatedActor(actor)) {
    return err(appError('forbidden', 'agents and runs cannot decide gates'));
  }

  const status: GateStatus = decision === 'approved' ? 'approved' : 'rejected';
  const decidedAt = clock.now();
  const next = cloneGate(gate, {
    status,
    decidedBy: actor,
    decidedAt,
    comment: input.comment,
    approvalId: input.approvalId,
  });
  const event = createEvent(
    {
      type: 'gate.decided',
      aggregate: 'run',
      aggregateId: gate.runId,
      payload: {
        gateId: gate.id,
        stepId: gate.stepId,
        kind: gate.kind,
        status,
        comment: input.comment,
      },
      actor,
    },
    clock,
  );
  return ok({ gate: next, event });
}

/** Returns true when the gate kind is one of the template-mandatory kinds. */
export function isMandatoryGateKind(kind: GateKind): kind is MandatoryGateKind {
  switch (kind) {
    case 'spec_confirmation':
    case 'plan_approval':
    case 'pr_open':
    case 'external_write':
    case 'learning_approval':
      return true;
    case 'plan_amendment':
      return false;
    default:
      return assertNever(kind);
  }
}
