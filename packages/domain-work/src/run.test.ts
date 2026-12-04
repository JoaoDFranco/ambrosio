// SPDX-License-Identifier: Apache-2.0
import { type Clock } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';
import type { WorkflowStep } from '@ambrosio/schemas';

import { type Gate } from './gate';
import {
  assertBlueprintFresh,
  bindRunToPlan,
  canStartStep,
  createRun,
  transitionRun,
  transitionStep,
  type ApprovedPlanBinding,
  type BlueprintPin,
  type Run,
  type RunStep,
} from './run';

function fixedClock(iso: string): Clock {
  const now = new Date(iso);
  return { now: (): Date => now };
}

const workflowSteps: WorkflowStep[] = [
  { id: 'intake', kind: 'agent', uses: 'intake', mandatory: true },
  {
    id: 'confirm-spec',
    kind: 'gate',
    mandatory: true,
    approvalAction: 'intake.confirm',
    skipWhen: 'baseline-unchanged',
  },
  { id: 'orchestrate', kind: 'agent', uses: 'orchestrate' },
  { id: 'approve-plan', kind: 'gate', mandatory: true, approvalAction: 'plan.approve' },
  { id: 'implement', kind: 'agent', blueprint: 'implementer-backend' },
  { id: 'verify', kind: 'deterministic', action: 'repo.test-and-lint' },
  { id: 'open-pr', kind: 'deterministic', action: 'github.create-pr' },
];

function pinHash(label: string): string {
  const hex = Array.from({ length: 64 }, (_, index) => {
    const n = label.charCodeAt(index % label.length) & 0xf;
    return n.toString(16);
  }).join('');
  return `sha256:${hex}`;
}

function basePins(): Record<string, BlueprintPin> {
  return {
    intake: { key: 'intake', version: '1.0.0', hash: pinHash('intake'), mode: 'ask' },
    orchestrate: { key: 'orchestrate', version: '1.0.0', hash: pinHash('orch'), mode: 'plan' },
    implement: { key: 'implementer-backend', version: '1.0.0', hash: pinHash('impl') },
  };
}

function buildRun(pins: Record<string, BlueprintPin> = basePins()): {
  run: Run;
  steps: readonly RunStep[];
} {
  const created = createRun({
    id: 'run-1',
    workItemId: 'wi-1',
    workflowKey: 'feature-task',
    workflowVersion: '1.0.0',
    runner: 'cursor-cli',
    workflowSteps,
    blueprintPins: pins,
  });
  if (!created.ok) {
    throw new Error('expected run creation to succeed');
  }
  return created.value;
}

function startedRun(pins?: Record<string, BlueprintPin>): {
  run: Run;
  steps: readonly RunStep[];
} {
  const { run, steps } = buildRun(pins);
  const started = transitionRun(
    run,
    steps,
    { kind: 'start' },
    fixedClock('2026-01-01T00:00:00.000Z'),
    'user:me',
  );
  if (!started.ok) {
    throw new Error('expected run start to succeed');
  }
  return { run: started.value.run, steps: started.value.steps };
}

function stepNamed(steps: readonly RunStep[], name: string): RunStep {
  const step = steps.find((entry) => entry.name === name);
  if (step === undefined) {
    throw new Error(`expected step ${name}`);
  }
  return step;
}

function bothPrefixGatesApproved(): Gate[] {
  return [gateForStep('confirm-spec', 'approved'), gateForStep('approve-plan', 'approved')];
}

function approvedBinding(): ApprovedPlanBinding {
  return {
    planId: 'plan-1',
    planHash: 'sha256:plan',
    status: 'approved',
    stepIds: ['implement'],
  };
}

function gateForStep(stepName: string, status: Gate['status']): Gate {
  return {
    id: `gate-${stepName}`,
    runId: 'run-1',
    stepId: stepName,
    kind: 'plan_approval',
    status,
    decidedBy: status === 'approved' ? 'user:me' : null,
    decidedAt: status === 'approved' ? new Date('2026-01-01T00:00:00.000Z') : null,
    comment: null,
    approvalId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

describe('canStartStep plan binding', () => {
  it('refuses a worktree-changing step without an approved plan with matching hash', () => {
    const { run, steps } = buildRun();
    const started = transitionRun(
      run,
      steps,
      { kind: 'start' },
      fixedClock('2026-01-01T00:00:00.000Z'),
      'user:me',
    );
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const implement = started.value.steps.find((step) => step.name === 'implement');
    expect(implement).toBeDefined();
    if (implement === undefined) {
      return;
    }
    const gates = [
      gateForStep('confirm-spec', 'approved'),
      gateForStep('approve-plan', 'approved'),
    ];
    const denied = canStartStep(started.value.run, implement, null, {
      gates,
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }

    const bound = bindRunToPlan(started.value.run, approvedBinding());
    const allowed = canStartStep(bound, implement, approvedBinding(), {
      gates,
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(allowed.ok).toBe(true);
  });

  it('refuses a step when the binding plan hash differs from the hash the run is bound to', () => {
    const { run, steps } = startedRun();
    const bound = bindRunToPlan(run, approvedBinding());
    const mismatched: ApprovedPlanBinding = { ...approvedBinding(), planHash: 'sha256:other' };
    const denied = canStartStep(bound, stepNamed(steps, 'implement'), mismatched, {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }
  });

  it('refuses a step when the run was never bound even though an approved binding is supplied', () => {
    const { run, steps } = startedRun();
    const denied = canStartStep(run, stepNamed(steps, 'implement'), approvedBinding(), {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }
  });

  it('refuses a worktree step that the approved plan does not list', () => {
    const { run, steps } = startedRun();
    const binding: ApprovedPlanBinding = { ...approvedBinding(), stepIds: ['verify'] };
    const bound = bindRunToPlan(run, binding);
    const denied = canStartStep(bound, stepNamed(steps, 'implement'), binding, {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }
  });

  it('refuses an external-effect step without a plan binding and admits it once the plan lists it', () => {
    const { run, steps } = startedRun();
    const openPr = stepNamed(steps, 'open-pr');
    const denied = canStartStep(run, openPr, null, {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: null,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }

    const binding: ApprovedPlanBinding = {
      ...approvedBinding(),
      stepIds: ['implement', 'open-pr'],
    };
    const allowed = canStartStep(bindRunToPlan(run, binding), openPr, binding, {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: null,
    });
    expect(allowed.ok).toBe(true);
  });

  it('blocks a step after a rejected gate and when the resolved blueprint hash is missing', () => {
    const { run, steps } = buildRun();
    const started = transitionRun(
      run,
      steps,
      { kind: 'start' },
      fixedClock('2026-01-01T00:00:00.000Z'),
      'user:me',
    );
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const bound = bindRunToPlan(started.value.run, approvedBinding());
    const implement = started.value.steps.find((step) => step.name === 'implement');
    expect(implement).toBeDefined();
    if (implement === undefined) {
      return;
    }
    const afterRejected = canStartStep(bound, implement, approvedBinding(), {
      gates: [gateForStep('confirm-spec', 'approved'), gateForStep('approve-plan', 'rejected')],
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(afterRejected.ok).toBe(false);
    if (!afterRejected.ok) {
      expect(afterRejected.error.code).toBe('precondition_failed');
    }

    const missingHash = canStartStep(bound, implement, approvedBinding(), {
      gates: [gateForStep('confirm-spec', 'approved'), gateForStep('approve-plan', 'approved')],
      workflowSteps,
      resolvedBlueprintHash: null,
    });
    expect(missingHash.ok).toBe(false);
    if (!missingHash.ok) {
      expect(missingHash.error.code).toBe('precondition_failed');
    }
  });

  it('matches gates stored under the run step id', () => {
    const { run, steps } = buildRun();
    const started = transitionRun(
      run,
      steps,
      { kind: 'start' },
      fixedClock('2026-01-01T00:00:00.000Z'),
      'user:me',
    );
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const bound = bindRunToPlan(started.value.run, approvedBinding());
    const implement = started.value.steps.find((step) => step.name === 'implement');
    expect(implement).toBeDefined();
    if (implement === undefined) {
      return;
    }
    const gateByRunStepId: Gate = {
      ...gateForStep('approve-plan', 'approved'),
      stepId: 'run-1:approve-plan',
    };
    const allowed = canStartStep(bound, implement, approvedBinding(), {
      gates: [gateForStep('confirm-spec', 'approved'), gateByRunStepId],
      workflowSteps,
      resolvedBlueprintHash: pinHash('impl'),
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('canStartStep read-only pre-plan', () => {
  it('allows read-only intake steps before a plan exists', () => {
    const { run, steps } = buildRun();
    const started = transitionRun(
      run,
      steps,
      { kind: 'start' },
      fixedClock('2026-01-01T00:00:00.000Z'),
      'user:me',
    );
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const intake = started.value.steps.find((step) => step.name === 'intake');
    expect(intake).toBeDefined();
    if (intake === undefined) {
      return;
    }
    const allowed = canStartStep(started.value.run, intake, null, {
      gates: [],
      workflowSteps,
      resolvedBlueprintHash: pinHash('intake'),
    });
    expect(allowed.ok).toBe(true);
  });

  it('admits the shipped intake, orchestrate and plan gate steps before a plan using pinned modes', () => {
    const { run, steps } = startedRun();
    expect(stepNamed(steps, 'intake').resolvedMode).toBe('ask');
    expect(stepNamed(steps, 'orchestrate').resolvedMode).toBe('plan');
    const gates = [gateForStep('confirm-spec', 'approved')];
    expect(
      canStartStep(run, stepNamed(steps, 'orchestrate'), null, {
        gates,
        workflowSteps,
        resolvedBlueprintHash: pinHash('orch'),
      }).ok,
    ).toBe(true);
    expect(
      canStartStep(run, stepNamed(steps, 'approve-plan'), null, {
        gates,
        workflowSteps,
        resolvedBlueprintHash: null,
      }).ok,
    ).toBe(true);
  });

  it('refuses orchestrate before a plan when no read-only mode is pinned for it', () => {
    const pins = basePins();
    const { run, steps } = startedRun({
      ...pins,
      orchestrate: { key: 'orchestrate', version: '1.0.0', hash: pinHash('orch') },
    });
    const denied = canStartStep(run, stepNamed(steps, 'orchestrate'), null, {
      gates: [gateForStep('confirm-spec', 'approved')],
      workflowSteps,
      resolvedBlueprintHash: pinHash('orch'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }
  });

  it('refuses a read-only step after the mandatory prefix until a plan is bound', () => {
    const { run, steps } = startedRun();
    const verify = stepNamed(steps, 'verify');
    const denied = canStartStep(run, verify, null, {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: null,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('approval_required');
    }

    const allowed = canStartStep(bindRunToPlan(run, approvedBinding()), verify, approvedBinding(), {
      gates: bothPrefixGatesApproved(),
      workflowSteps,
      resolvedBlueprintHash: null,
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('canStartStep gate ordering', () => {
  it('does not block on a conditional gate step that was skipped', () => {
    const { run, steps } = startedRun();
    const skipped = transitionStep(
      run,
      stepNamed(steps, 'confirm-spec'),
      { kind: 'skip' },
      fixedClock('2026-01-01T00:00:00.000Z'),
      'user:me',
    );
    expect(skipped.ok).toBe(true);
    if (!skipped.ok) {
      return;
    }
    const runSteps = steps.map((step) =>
      step.id === skipped.value.step.id ? skipped.value.step : step,
    );
    const allowed = canStartStep(run, stepNamed(steps, 'orchestrate'), null, {
      gates: [],
      workflowSteps,
      resolvedBlueprintHash: pinHash('orch'),
      runSteps,
    });
    expect(allowed.ok).toBe(true);

    const withoutSteps = canStartStep(run, stepNamed(steps, 'orchestrate'), null, {
      gates: [],
      workflowSteps,
      resolvedBlueprintHash: pinHash('orch'),
    });
    expect(withoutSteps.ok).toBe(false);
  });

  it('uses the newest gate record for a step when older records exist', () => {
    const { run, steps } = startedRun();
    const older: Gate = { ...gateForStep('confirm-spec', 'approved'), id: 'gate-old' };
    const newer: Gate = {
      ...gateForStep('confirm-spec', 'pending'),
      id: 'gate-new',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const denied = canStartStep(run, stepNamed(steps, 'orchestrate'), null, {
      gates: [newer, older],
      workflowSteps,
      resolvedBlueprintHash: pinHash('orch'),
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('precondition_failed');
    }
  });
});

describe('blueprint pins', () => {
  it('fails creation when an agent step has no pin and rejects a changed blueprint hash as stale', () => {
    const missing = createRun({
      id: 'run-2',
      workItemId: 'wi-1',
      workflowKey: 'feature-task',
      workflowVersion: '1.0.0',
      runner: 'cursor-cli',
      workflowSteps: [{ id: 'implement', kind: 'agent', blueprint: 'implementer-backend' }],
      blueprintPins: {},
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('validation_failed');
    }

    const { steps } = buildRun();
    const implement = steps.find((step) => step.name === 'implement');
    expect(implement).toBeDefined();
    if (implement === undefined) {
      return;
    }
    const stale = assertBlueprintFresh(implement, pinHash('changed'));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('stale');
    }
  });

  it('rejects pins with invalid hash format or key mismatch', () => {
    const badHash = createRun({
      id: 'run-bad-hash',
      workItemId: 'wi-1',
      workflowKey: 'feature-task',
      workflowVersion: '1.0.0',
      runner: 'cursor-cli',
      workflowSteps: [{ id: 'implement', kind: 'agent', blueprint: 'implementer-backend' }],
      blueprintPins: {
        implement: { key: 'implementer-backend', version: '1.0.0', hash: 'sha256:short' },
      },
    });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) {
      expect(badHash.error.code).toBe('validation_failed');
    }

    const badKey = createRun({
      id: 'run-bad-key',
      workItemId: 'wi-1',
      workflowKey: 'feature-task',
      workflowVersion: '1.0.0',
      runner: 'cursor-cli',
      workflowSteps: [{ id: 'implement', kind: 'agent', blueprint: 'implementer-backend' }],
      blueprintPins: {
        implement: { key: 'wrong-key', version: '1.0.0', hash: pinHash('impl') },
      },
    });
    expect(badKey.ok).toBe(false);
  });

  it('accepts a resolved key for a templated blueprint and rejects one outside the template', () => {
    const templated: WorkflowStep[] = [
      { id: 'implement', kind: 'agent', blueprint: 'implementer-{stack}' },
    ];
    const resolved = createRun({
      id: 'run-templated',
      workItemId: 'wi-1',
      workflowKey: 'feature-task',
      workflowVersion: '1.0.0',
      runner: 'cursor-cli',
      workflowSteps: templated,
      blueprintPins: {
        implement: { key: 'implementer-backend', version: '1.0.0', hash: pinHash('impl') },
      },
    });
    expect(resolved.ok).toBe(true);

    const outside = createRun({
      id: 'run-templated-bad',
      workItemId: 'wi-1',
      workflowKey: 'feature-task',
      workflowVersion: '1.0.0',
      runner: 'cursor-cli',
      workflowSteps: templated,
      blueprintPins: {
        implement: { key: 'reviewer-backend', version: '1.0.0', hash: pinHash('impl') },
      },
    });
    expect(outside.ok).toBe(false);
  });
});

describe('run and step transitions', () => {
  it('cancels pending and running steps and leaves terminal states unchanged', () => {
    const clock = fixedClock('2026-01-02T00:00:00.000Z');
    const { run, steps } = buildRun();
    const started = transitionRun(run, steps, { kind: 'start' }, clock, 'user:me');
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const intake = started.value.steps.find((step) => step.name === 'intake');
    expect(intake).toBeDefined();
    if (intake === undefined) {
      return;
    }
    const runningIntake = transitionStep(
      started.value.run,
      intake,
      { kind: 'start' },
      clock,
      'user:me',
    );
    expect(runningIntake.ok).toBe(true);
    if (!runningIntake.ok) {
      return;
    }
    const stepsAfterStart = started.value.steps.map((step) =>
      step.id === intake.id ? runningIntake.value.step : step,
    );

    const cancelled = transitionRun(
      started.value.run,
      stepsAfterStart,
      { kind: 'cancel' },
      clock,
      'user:me',
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) {
      return;
    }
    expect(cancelled.value.run.status).toBe('cancelled');
    expect(cancelled.value.events.some((event) => event.type === 'run.cancelled')).toBe(true);
    expect(cancelled.value.steps.every((step) => step.status === 'cancelled')).toBe(true);

    const again = transitionRun(
      cancelled.value.run,
      cancelled.value.steps,
      { kind: 'start' },
      clock,
      'user:me',
    );
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('precondition_failed');
    }
  });

  it('emits run and step lifecycle events and rejects illegal step edges', () => {
    const clock = fixedClock('2026-01-03T00:00:00.000Z');
    const { run, steps } = buildRun();
    const started = transitionRun(run, steps, { kind: 'start' }, clock, 'user:me');
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    expect(started.value.events.some((event) => event.type === 'run.started')).toBe(true);

    const intake = started.value.steps.find((step) => step.name === 'intake');
    expect(intake).toBeDefined();
    if (intake === undefined) {
      return;
    }
    const stepStarted = transitionStep(
      started.value.run,
      intake,
      { kind: 'start' },
      clock,
      'user:me',
    );
    expect(stepStarted.ok).toBe(true);
    if (!stepStarted.ok) {
      return;
    }
    expect(stepStarted.value.events.some((event) => event.type === 'run.step.started')).toBe(true);

    const completed = transitionStep(
      started.value.run,
      stepStarted.value.step,
      { kind: 'succeed' },
      clock,
      'user:me',
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) {
      return;
    }
    expect(completed.value.events.some((event) => event.type === 'run.step.completed')).toBe(true);

    const runDone = transitionRun(started.value.run, steps, { kind: 'succeed' }, clock, 'user:me');
    expect(runDone.ok).toBe(true);
    if (!runDone.ok) {
      return;
    }
    expect(runDone.value.events.some((event) => event.type === 'run.completed')).toBe(true);

    const skipRunning = transitionStep(
      started.value.run,
      stepStarted.value.step,
      { kind: 'skip' },
      clock,
      'user:me',
    );
    expect(skipRunning.ok).toBe(false);
    if (!skipRunning.ok) {
      expect(skipRunning.error.code).toBe('precondition_failed');
    }
  });
});
