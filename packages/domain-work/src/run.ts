// SPDX-License-Identifier: Apache-2.0
// Run and step state machines, plan binding and blueprint pinning.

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
import type { WorkflowStep } from '@ambrosio/schemas';

import { type Gate } from './gate';
import {
  classifyStepEffect,
  effectInputFromWorkflowStep,
  IMPLEMENTATION_PREFIX,
  isImplementationWorkflowKey,
  type StepEffect,
} from './workflow';

export const RUN_STATES = [
  'queued',
  'running',
  'waiting_gate',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export type RunState = (typeof RUN_STATES)[number];

export const STEP_STATES = [
  'queued',
  'running',
  'waiting_gate',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
] as const;

export type StepState = (typeof STEP_STATES)[number];

export type ApprovedPlanBinding = {
  readonly planId: string;
  readonly planHash: string;
  readonly status: 'approved';
  readonly stepIds: readonly string[];
};

export type BlueprintPin = {
  readonly key: string;
  readonly version: string;
  readonly hash: string;
  /** Agent mode the runner enforces for the pinned blueprint or sub-workflow; overrides the step mode. */
  readonly mode?: string;
};

export type Run = {
  readonly id: string;
  readonly workItemId: string;
  readonly workflowKey: string;
  readonly workflowVersion: string;
  readonly planId: string | null;
  readonly planHash: string | null;
  readonly status: RunState;
  readonly runner: string;
  readonly stepOrder: readonly string[];
};

export type RunStep = {
  readonly id: string;
  readonly runId: string;
  readonly name: string;
  readonly kind: WorkflowStep['kind'];
  readonly status: StepState;
  readonly blueprintKey: string | null;
  readonly blueprintVersion: string | null;
  readonly blueprintHash: string | null;
  readonly resolvedMode: string | null;
  readonly action: string | null;
  readonly readOnly: boolean;
};

export type RunTransition =
  | { readonly kind: 'start' }
  | { readonly kind: 'enter_waiting_gate' }
  | { readonly kind: 'leave_waiting_gate' }
  | { readonly kind: 'succeed' }
  | { readonly kind: 'fail' }
  | { readonly kind: 'cancel' };

export type StepTransition =
  | { readonly kind: 'start' }
  | { readonly kind: 'enter_waiting_gate' }
  | { readonly kind: 'leave_waiting_gate' }
  | { readonly kind: 'succeed' }
  | { readonly kind: 'fail' }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'skip' };

export type RunMutation = {
  readonly run: Run;
  readonly steps: readonly RunStep[];
  readonly events: readonly DomainEvent[];
};

const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set(['succeeded', 'failed', 'cancelled']);

const TERMINAL_STEP_STATES: ReadonlySet<StepState> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
]);

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const BLUEPRINT_PLACEHOLDER = /\{[^{}]+\}/;

const PRE_PLAN_STEP_IDS: ReadonlySet<string> = new Set(IMPLEMENTATION_PREFIX);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blueprintKeyMatches(expected: string, actual: string): boolean {
  if (!BLUEPRINT_PLACEHOLDER.test(expected)) {
    return actual === expected;
  }
  const pattern = expected
    .split(BLUEPRINT_PLACEHOLDER)
    .map(escapeRegExp)
    .join('[a-z0-9][a-z0-9._-]*');
  return new RegExp(`^${pattern}$`).test(actual);
}

function expectedBlueprintKey(step: WorkflowStep): string | null {
  if (step.kind !== 'agent') {
    return null;
  }
  if ('blueprint' in step && step.blueprint !== undefined) {
    return step.blueprint;
  }
  if ('uses' in step && step.uses !== undefined) {
    return step.uses;
  }
  return null;
}

function invalidPinStepId(step: WorkflowStep, pin: BlueprintPin): string | null {
  if (!CONTENT_HASH_PATTERN.test(pin.hash)) {
    return step.id;
  }
  if (pin.key.length === 0 || pin.version.length === 0) {
    return step.id;
  }
  const expectedKey = expectedBlueprintKey(step);
  if (expectedKey !== null && !blueprintKeyMatches(expectedKey, pin.key)) {
    return step.id;
  }
  return null;
}

function cloneRun(run: Run, patch: Partial<Run>): Run {
  return { ...run, ...patch };
}

function cloneStep(step: RunStep, patch: Partial<RunStep>): RunStep {
  return { ...step, ...patch };
}

function runEvent(
  type:
    'run.started' | 'run.completed' | 'run.cancelled' | 'run.step.started' | 'run.step.completed',
  run: Run,
  payload: Record<string, unknown>,
  clock: Clock,
  actor: string,
): DomainEvent {
  return createEvent(
    {
      type,
      aggregate: 'run',
      aggregateId: run.id,
      payload,
      actor,
    },
    clock,
  );
}

function stepEffectForRunStep(step: RunStep): StepEffect {
  switch (step.kind) {
    case 'agent':
      return classifyStepEffect({
        kind: 'agent',
        mode: step.resolvedMode,
        readOnly: step.readOnly,
      });
    case 'deterministic':
      return classifyStepEffect({
        kind: 'deterministic',
        action: step.action ?? '',
        readOnly: step.readOnly,
      });
    case 'gate':
      return classifyStepEffect({ kind: 'gate' });
    case 'wait':
      return classifyStepEffect({ kind: 'wait' });
    default: {
      const _exhaustive: never = step.kind;
      return _exhaustive;
    }
  }
}

function gateDecisionBlocksNext(
  runId: string,
  priorWorkflowStep: WorkflowStep,
  priorRunStep: RunStep | undefined,
  gates: readonly Gate[],
): boolean {
  if (priorRunStep?.status === 'skipped' && priorWorkflowStep.skipWhen !== undefined) {
    return false;
  }
  const priorRunStepId = `${runId}:${priorWorkflowStep.id}`;
  let newest: Gate | undefined;
  for (const entry of gates) {
    if (entry.runId !== runId) {
      continue;
    }
    if (entry.stepId !== priorRunStepId && entry.stepId !== priorWorkflowStep.id) {
      continue;
    }
    if (newest === undefined || entry.createdAt.getTime() > newest.createdAt.getTime()) {
      newest = entry;
    }
  }
  return newest?.status !== 'approved';
}

/** Builds a queued run and steps; agent steps require blueprint pins. */
export function createRun(input: {
  readonly id: string;
  readonly workItemId: string;
  readonly workflowKey: string;
  readonly workflowVersion: string;
  readonly runner: string;
  readonly workflowSteps: readonly WorkflowStep[];
  readonly blueprintPins: Readonly<Record<string, BlueprintPin>>;
}): Result<{ readonly run: Run; readonly steps: readonly RunStep[] }, AppError> {
  const missingPins: string[] = [];
  const invalidPins: string[] = [];
  const steps: RunStep[] = [];
  for (const workflowStep of input.workflowSteps) {
    let blueprintKey: string | null = null;
    let blueprintVersion: string | null = null;
    let blueprintHash: string | null = null;
    let resolvedMode: string | null = null;
    let action: string | null = null;
    const readOnly = workflowStep.readOnly === true;

    if (workflowStep.kind === 'agent') {
      const pin = input.blueprintPins[workflowStep.id];
      if (pin === undefined) {
        missingPins.push(workflowStep.id);
      } else {
        const invalid = invalidPinStepId(workflowStep, pin);
        if (invalid !== null) {
          invalidPins.push(invalid);
        } else {
          blueprintKey = pin.key;
          blueprintVersion = pin.version;
          blueprintHash = pin.hash;
        }
      }
      resolvedMode = pin?.mode ?? workflowStep.mode ?? null;
    } else if (workflowStep.kind === 'deterministic') {
      action = workflowStep.action;
    }

    steps.push({
      id: `${input.id}:${workflowStep.id}`,
      runId: input.id,
      name: workflowStep.id,
      kind: workflowStep.kind,
      status: 'queued',
      blueprintKey,
      blueprintVersion,
      blueprintHash,
      resolvedMode,
      action,
      readOnly,
    });
  }

  if (missingPins.length > 0) {
    const unique = [...new Set(missingPins)].sort();
    return err(
      appError('validation_failed', `agent steps missing blueprint pins: ${unique.join(', ')}`),
    );
  }
  if (invalidPins.length > 0) {
    const unique = [...new Set(invalidPins)].sort();
    return err(
      appError(
        'validation_failed',
        `agent steps have invalid blueprint pins: ${unique.join(', ')}`,
      ),
    );
  }

  const run: Run = {
    id: input.id,
    workItemId: input.workItemId,
    workflowKey: input.workflowKey,
    workflowVersion: input.workflowVersion,
    planId: null,
    planHash: null,
    status: 'queued',
    runner: input.runner,
    stepOrder: input.workflowSteps.map((step) => step.id),
  };

  return ok({ run, steps });
}

/** Returns stale when a resolved blueprint hash no longer matches the pin. */
export function assertBlueprintFresh(step: RunStep, resolvedHash: string): Result<void, AppError> {
  if (step.kind !== 'agent') {
    return ok(undefined);
  }
  if (step.blueprintHash === null) {
    return err(appError('validation_failed', 'agent step is missing a blueprint pin'));
  }
  if (step.blueprintHash !== resolvedHash) {
    return err(appError('stale', 'blueprint content hash no longer matches the pin'));
  }
  return ok(undefined);
}

/** Applies an allowed run transition and emits run lifecycle events. */
export function transitionRun(
  run: Run,
  steps: readonly RunStep[],
  transition: RunTransition,
  clock: Clock,
  actor: string,
): Result<RunMutation, AppError> {
  if (TERMINAL_RUN_STATES.has(run.status)) {
    return err(appError('precondition_failed', 'terminal run cannot transition'));
  }

  const events: DomainEvent[] = [];

  switch (transition.kind) {
    case 'start': {
      if (run.status !== 'queued') {
        return err(appError('precondition_failed', 'only queued runs can start'));
      }
      const nextRun = cloneRun(run, { status: 'running' });
      events.push(runEvent('run.started', nextRun, { workflowKey: run.workflowKey }, clock, actor));
      return ok({ run: nextRun, steps, events });
    }
    case 'enter_waiting_gate': {
      if (run.status !== 'running') {
        return err(appError('precondition_failed', 'waiting gate requires a running run'));
      }
      return ok({ run: cloneRun(run, { status: 'waiting_gate' }), steps, events });
    }
    case 'leave_waiting_gate': {
      if (run.status !== 'waiting_gate') {
        return err(
          appError('precondition_failed', 'leave waiting gate requires waiting_gate status'),
        );
      }
      return ok({ run: cloneRun(run, { status: 'running' }), steps, events });
    }
    case 'succeed': {
      if (run.status !== 'running' && run.status !== 'waiting_gate') {
        return err(appError('precondition_failed', 'succeed requires running or waiting_gate'));
      }
      const nextRun = cloneRun(run, { status: 'succeeded' });
      events.push(runEvent('run.completed', nextRun, { status: 'succeeded' }, clock, actor));
      return ok({ run: nextRun, steps, events });
    }
    case 'fail': {
      if (run.status !== 'running' && run.status !== 'waiting_gate') {
        return err(appError('precondition_failed', 'fail requires running or waiting_gate'));
      }
      const nextRun = cloneRun(run, { status: 'failed' });
      events.push(runEvent('run.completed', nextRun, { status: 'failed' }, clock, actor));
      return ok({ run: nextRun, steps, events });
    }
    case 'cancel': {
      const nextRun = cloneRun(run, { status: 'cancelled' });
      const nextSteps = steps.map((step) => {
        if (
          step.status === 'queued' ||
          step.status === 'running' ||
          step.status === 'waiting_gate'
        ) {
          return cloneStep(step, { status: 'cancelled' });
        }
        return step;
      });
      events.push(runEvent('run.cancelled', nextRun, {}, clock, actor));
      return ok({ run: nextRun, steps: nextSteps, events });
    }
    default:
      return assertNever(transition);
  }
}

/** Applies an allowed step transition and emits step lifecycle events. */
export function transitionStep(
  run: Run,
  step: RunStep,
  transition: StepTransition,
  clock: Clock,
  actor: string,
): Result<{ readonly step: RunStep; readonly events: readonly DomainEvent[] }, AppError> {
  if (TERMINAL_STEP_STATES.has(step.status)) {
    return err(appError('precondition_failed', 'terminal step cannot transition'));
  }

  const events: DomainEvent[] = [];

  switch (transition.kind) {
    case 'start': {
      if (step.status !== 'queued') {
        return err(appError('precondition_failed', 'only queued steps can start'));
      }
      const next = cloneStep(step, { status: 'running' });
      events.push(
        runEvent('run.step.started', run, { stepId: step.id, stepName: step.name }, clock, actor),
      );
      return ok({ step: next, events });
    }
    case 'enter_waiting_gate': {
      if (step.status !== 'running') {
        return err(appError('precondition_failed', 'waiting gate requires a running step'));
      }
      return ok({ step: cloneStep(step, { status: 'waiting_gate' }), events });
    }
    case 'leave_waiting_gate': {
      if (step.status !== 'waiting_gate') {
        return err(
          appError('precondition_failed', 'leave waiting gate requires waiting_gate status'),
        );
      }
      return ok({ step: cloneStep(step, { status: 'running' }), events });
    }
    case 'succeed': {
      if (step.status !== 'running' && step.status !== 'waiting_gate') {
        return err(appError('precondition_failed', 'succeed requires running or waiting_gate'));
      }
      const next = cloneStep(step, { status: 'succeeded' });
      events.push(
        runEvent(
          'run.step.completed',
          run,
          { stepId: step.id, stepName: step.name, status: 'succeeded' },
          clock,
          actor,
        ),
      );
      return ok({ step: next, events });
    }
    case 'fail': {
      if (step.status !== 'running' && step.status !== 'waiting_gate') {
        return err(appError('precondition_failed', 'fail requires running or waiting_gate'));
      }
      const next = cloneStep(step, { status: 'failed' });
      events.push(
        runEvent(
          'run.step.completed',
          run,
          { stepId: step.id, stepName: step.name, status: 'failed' },
          clock,
          actor,
        ),
      );
      return ok({ step: next, events });
    }
    case 'cancel':
      return ok({ step: cloneStep(step, { status: 'cancelled' }), events });
    case 'skip': {
      if (step.status !== 'queued') {
        return err(appError('precondition_failed', 'only queued steps can be skipped'));
      }
      return ok({ step: cloneStep(step, { status: 'skipped' }), events });
    }
    default:
      return assertNever(transition);
  }
}

export type CanStartStepContext = {
  readonly gates: readonly Gate[];
  readonly workflowSteps: readonly WorkflowStep[];
  readonly resolvedBlueprintHash: string | null;
  /** Current run steps; a skipped conditional gate only stops blocking when its step is listed. */
  readonly runSteps?: readonly RunStep[];
};

/** Enforces plan binding, gate ordering and blueprint freshness before a step runs. */
export function canStartStep(
  run: Run,
  step: RunStep,
  binding: ApprovedPlanBinding | null,
  context: CanStartStepContext,
): Result<void, AppError> {
  if (run.status !== 'running' && run.status !== 'waiting_gate') {
    return err(appError('precondition_failed', 'run must be active to start a step'));
  }

  if (step.kind === 'agent') {
    if (context.resolvedBlueprintHash === null) {
      return err(
        appError('precondition_failed', 'agent step requires a resolved blueprint content hash'),
      );
    }
    const fresh = assertBlueprintFresh(step, context.resolvedBlueprintHash);
    if (!fresh.ok) {
      return fresh;
    }
  }

  const stepIndex = run.stepOrder.indexOf(step.name);
  if (stepIndex < 0) {
    return err(appError('precondition_failed', 'step is not part of the run workflow'));
  }

  for (let i = 0; i < stepIndex; i += 1) {
    const priorName = run.stepOrder[i];
    if (priorName === undefined) {
      continue;
    }
    const priorWorkflowStep = context.workflowSteps.find((entry) => entry.id === priorName);
    const priorRunStep = context.runSteps?.find((entry) => entry.name === priorName);
    if (
      priorWorkflowStep?.kind === 'gate' &&
      gateDecisionBlocksNext(run.id, priorWorkflowStep, priorRunStep, context.gates)
    ) {
      return err(appError('precondition_failed', 'prior gate is undecided'));
    }
  }

  const workflowStep = context.workflowSteps.find((entry) => entry.id === step.name);
  if (workflowStep === undefined) {
    return err(appError('precondition_failed', 'workflow step definition is missing'));
  }

  const effect =
    step.kind === 'agent'
      ? stepEffectForRunStep(step)
      : classifyStepEffect(effectInputFromWorkflowStep(workflowStep));

  const planDriven =
    isImplementationWorkflowKey(run.workflowKey) ||
    run.stepOrder.includes(IMPLEMENTATION_PREFIX[3]);
  if (effect === 'read_only' && (!planDriven || PRE_PLAN_STEP_IDS.has(step.name))) {
    return ok(undefined);
  }

  if (binding === null) {
    return err(
      appError(
        'approval_required',
        effect === 'read_only'
          ? 'only the mandatory pre-plan steps may run before an approved plan'
          : 'non read-only step requires an approved plan',
      ),
    );
  }

  if (binding.status !== 'approved') {
    return err(appError('approval_required', 'plan binding is not approved'));
  }
  if (run.planId !== null && run.planId !== binding.planId) {
    return err(appError('approval_required', 'run plan id does not match binding'));
  }
  if (run.planHash !== null && run.planHash !== binding.planHash) {
    return err(appError('approval_required', 'run plan hash does not match binding'));
  }
  if (run.planHash === null) {
    return err(appError('approval_required', 'run is not bound to the approved plan hash'));
  }
  if (effect !== 'read_only' && !binding.stepIds.includes(step.name)) {
    return err(appError('approval_required', 'step is not in the approved plan'));
  }

  return ok(undefined);
}

export function bindRunToPlan(run: Run, binding: ApprovedPlanBinding): Run {
  return cloneRun(run, { planId: binding.planId, planHash: binding.planHash });
}
