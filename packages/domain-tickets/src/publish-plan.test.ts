// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  assertApprovedPayload,
  buildPublishPlan,
  deriveIdempotencyKey,
  nextExecutableStep,
  planPayloadHash,
  summarisePartialFailure,
  transitionStep,
  type OperationStepState,
  type PlanBoard,
  type PlanDraftPayload,
  type PublishPlan,
} from './publish-plan';
import { assessRecovery, validateRecoveryDecision } from './recovery';

function applyTransition(
  plan: PublishPlan,
  stepId: string,
  state: OperationStepState,
  patch?: Readonly<{ approvalId?: string; issueKey?: string }>,
): PublishPlan {
  const effectivePatch =
    state === 'in_flight' && patch?.approvalId === undefined
      ? { ...patch, approvalId: 'approval-test' }
      : patch;
  const result = transitionStep(plan, stepId, state, effectivePatch);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const testBoard: PlanBoard = {
  boardId: '7',
  filterConditions: [{ kind: 'project', projectKey: 'PROJ' }],
};

function sampleDraft(overrides: Partial<PlanDraftPayload> = {}): PlanDraftPayload {
  return {
    draftId: 'draft-1',
    renderedPayload: { title: 'Do the thing' },
    fieldValues: { summary: 'Do the thing' },
    placement: { kind: 'iteration', iterationId: '10' },
    ...overrides,
  };
}

describe('buildPublishPlan step ordering', () => {
  it('orders steps create then link_parent then place', () => {
    const plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [
        sampleDraft({
          parentDraftId: 'epic-1',
        }),
      ],
    });

    expect(plan.steps.map((step) => step.step)).toEqual(['create', 'link_parent', 'place']);
  });

  it('omits link_parent when no parent is set', () => {
    const plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft()],
    });

    expect(plan.steps.map((step) => step.step)).toEqual(['create', 'place']);
  });

  it('omits placement for a no-iteration choice', () => {
    const plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft({ placement: { kind: 'none' } })],
    });

    expect(plan.steps.map((step) => step.step)).toEqual(['create']);
  });
});

describe('deriveIdempotencyKey', () => {
  it('produces identical keys across retries and rebuilds of the same plan', () => {
    const input = { planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] };
    const first = buildPublishPlan(input);
    const second = buildPublishPlan(input);

    expect(first.steps[0]?.idempotencyKey).toBe(second.steps[0]?.idempotencyKey);
    expect(first.steps[0]?.idempotencyKey).toBe(
      deriveIdempotencyKey('plan-a', 'draft-1', 'create'),
    );

    const keys = first.steps.map((step) => step.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('planPayloadHash and assertApprovedPayload', () => {
  it('returns approval_invalid when the plan content changes after approval', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const approved = planPayloadHash(plan);

    const amended = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft({ fieldValues: { summary: 'Changed summary' } })],
    });

    const result = assertApprovedPayload(amended, approved);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('approval_invalid');
  });
});

describe('partial failure handling', () => {
  it('stops the sequence after a failed step and lists existing issues without delete steps', () => {
    let plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft({ draftId: 'draft-1' }), sampleDraft({ draftId: 'draft-2' })],
    });

    const first = plan.steps[0];
    expect(first).toBeDefined();
    if (first === undefined) {
      return;
    }

    plan = applyTransition(plan, first.stepId, 'in_flight');
    plan = applyTransition(plan, first.stepId, 'succeeded', { issueKey: 'PROJ-1' });

    const second = plan.steps.find((step) => step.draftId === 'draft-2' && step.step === 'create');
    expect(second).toBeDefined();
    if (second === undefined) {
      return;
    }

    plan = applyTransition(plan, second.stepId, 'in_flight');
    plan = applyTransition(plan, second.stepId, 'failed');

    expect(nextExecutableStep(plan)).toBeNull();

    const summary = summarisePartialFailure(plan);
    expect(summary.existingIssueKeys).toEqual(['PROJ-1']);
    expect(summary.failedSteps.map((step) => step.stepId)).toEqual(['draft-2:create']);
    expect(summary.notExecutedSteps.map((step) => step.stepId)).toEqual([
      'draft-1:place',
      'draft-2:place',
    ]);
    expect(summary.cleanupChecklist.join(' ')).not.toMatch(/delete/i);
  });

  it('lists pending steps that sit before the failed step in the plan as not executed', () => {
    let plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [
        sampleDraft({ draftId: 'story-1', parentDraftId: 'epic-1' }),
        sampleDraft({ draftId: 'epic-1' }),
      ],
    });

    plan = applyTransition(plan, 'story-1:create', 'in_flight');
    plan = applyTransition(plan, 'story-1:create', 'succeeded', { issueKey: 'PROJ-1' });
    expect(nextExecutableStep(plan)?.stepId).toBe('epic-1:create');
    plan = applyTransition(plan, 'epic-1:create', 'in_flight');
    plan = applyTransition(plan, 'epic-1:create', 'failed');

    const summary = summarisePartialFailure(plan);
    expect(summary.existingIssueKeys).toEqual(['PROJ-1']);
    expect(summary.failedSteps.map((step) => step.stepId)).toEqual(['epic-1:create']);
    expect(summary.notExecutedSteps.map((step) => step.stepId)).toEqual([
      'story-1:link_parent',
      'story-1:place',
      'epic-1:place',
    ]);
  });
});

describe('sequencing while a step is in flight', () => {
  it('returns no next step while any step is in flight so recovery runs first', () => {
    let plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft({ draftId: 'draft-1' }), sampleDraft({ draftId: 'draft-2' })],
    });
    plan = applyTransition(plan, 'draft-1:create', 'in_flight');

    expect(nextExecutableStep(plan)).toBeNull();
  });
});

describe('create step success requires an issue key', () => {
  it('returns invariant_violated when a create step succeeds without an issue key', () => {
    let plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    plan = applyTransition(plan, 'draft-1:create', 'in_flight');

    const missing = transitionStep(plan, 'draft-1:create', 'succeeded');
    const empty = transitionStep(plan, 'draft-1:create', 'succeeded', { issueKey: '' });

    for (const result of [missing, empty]) {
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

describe('approval hash covers the chosen board', () => {
  it('returns approval_invalid when the board or its filter changes after approval', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const approved = planPayloadHash(plan);

    const otherBoard = buildPublishPlan({
      planId: 'plan-a',
      board: { ...testBoard, boardId: '8' },
      drafts: [sampleDraft()],
    });
    const otherFilter = buildPublishPlan({
      planId: 'plan-a',
      board: { boardId: '7', filterConditions: [{ kind: 'project', projectKey: 'OTHER' }] },
      drafts: [sampleDraft()],
    });

    for (const amended of [otherBoard, otherFilter]) {
      const result = assertApprovedPayload(amended, approved);
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('approval_invalid');
    }
  });
});

describe('transitionStep invariants', () => {
  it('rejects in flight until dependencies succeed', () => {
    const plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [sampleDraft({ parentDraftId: 'epic-1' })],
    });
    const linkStep = plan.steps.find((step) => step.step === 'link_parent');
    expect(linkStep).toBeDefined();
    if (linkStep === undefined) {
      return;
    }

    const result = transitionStep(plan, linkStep.stepId, 'in_flight', {
      approvalId: 'approval-test',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('invariant_violated');
  });

  it('returns approval_invalid when moving to in flight without an approval id', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const createStep = plan.steps[0];
    expect(createStep).toBeDefined();
    if (createStep === undefined) {
      return;
    }

    const result = transitionStep(plan, createStep.stepId, 'in_flight');
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('approval_invalid');
  });

  it('records approvalId on the step when moving to in flight', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const createStep = plan.steps[0];
    expect(createStep).toBeDefined();
    if (createStep === undefined) {
      return;
    }

    const updated = applyTransition(plan, createStep.stepId, 'in_flight', {
      approvalId: 'approval-42',
    });
    const step = updated.steps.find((candidate) => candidate.stepId === createStep.stepId);
    expect(step?.approvalId).toBe('approval-42');
    expect(step?.attempts).toBe(1);
  });

  it('returns invariant_violated for illegal transitions', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const createStep = plan.steps[0];
    expect(createStep).toBeDefined();
    if (createStep === undefined) {
      return;
    }

    const pendingToSucceeded = transitionStep(plan, createStep.stepId, 'succeeded');
    expect(pendingToSucceeded.ok).toBe(false);
    if (pendingToSucceeded.ok) {
      return;
    }
    expect(pendingToSucceeded.error.code).toBe('invariant_violated');

    let inFlight = applyTransition(plan, createStep.stepId, 'in_flight');
    const inFlightToPending = transitionStep(inFlight, createStep.stepId, 'pending');
    expect(inFlightToPending.ok).toBe(false);
    if (inFlightToPending.ok) {
      return;
    }
    expect(inFlightToPending.error.code).toBe('invariant_violated');

    inFlight = applyTransition(plan, createStep.stepId, 'in_flight');
    const succeeded = applyTransition(inFlight, createStep.stepId, 'succeeded', {
      issueKey: 'PROJ-1',
    });
    const fromSucceeded = transitionStep(succeeded, createStep.stepId, 'in_flight', {
      approvalId: 'approval-test',
    });
    expect(fromSucceeded.ok).toBe(false);
    if (fromSucceeded.ok) {
      return;
    }
    expect(fromSucceeded.error.code).toBe('invariant_violated');
  });

  it('reuses the idempotency key and increments attempts on fail then retry', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const createStep = plan.steps[0];
    expect(createStep).toBeDefined();
    if (createStep === undefined) {
      return;
    }

    const key = createStep.idempotencyKey;
    let current = applyTransition(plan, createStep.stepId, 'in_flight');
    current = applyTransition(current, createStep.stepId, 'failed');
    current = applyTransition(current, createStep.stepId, 'in_flight');

    const step = current.steps.find((candidate) => candidate.stepId === createStep.stepId);
    expect(step?.idempotencyKey).toBe(key);
    expect(step?.attempts).toBe(2);
  });

  it('blocks child link_parent until the epic create step has succeeded', () => {
    const plan = buildPublishPlan({
      planId: 'plan-a',
      board: testBoard,
      drafts: [
        sampleDraft({ draftId: 'epic-1', placement: { kind: 'iteration', iterationId: '10' } }),
        sampleDraft({
          draftId: 'story-1',
          parentDraftId: 'epic-1',
          placement: { kind: 'iteration', iterationId: '10' },
        }),
      ],
    });

    const childLink = plan.steps.find(
      (step) => step.draftId === 'story-1' && step.step === 'link_parent',
    );
    expect(childLink).toBeDefined();
    if (childLink === undefined) {
      return;
    }
    expect(childLink.dependsOn).toContain('epic-1:create');

    const blocked = transitionStep(plan, childLink.stepId, 'in_flight', {
      approvalId: 'approval-test',
    });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) {
      return;
    }
    expect(blocked.error.code).toBe('invariant_violated');

    const epicCreate = plan.steps.find(
      (step) => step.draftId === 'epic-1' && step.step === 'create',
    );
    expect(epicCreate).toBeDefined();
    if (epicCreate === undefined) {
      return;
    }

    let progressed = applyTransition(plan, epicCreate.stepId, 'in_flight');
    progressed = applyTransition(progressed, epicCreate.stepId, 'succeeded', {
      issueKey: 'PROJ-100',
    });

    const storyCreate = progressed.steps.find(
      (step) => step.draftId === 'story-1' && step.step === 'create',
    );
    expect(storyCreate).toBeDefined();
    if (storyCreate === undefined) {
      return;
    }
    progressed = applyTransition(progressed, storyCreate.stepId, 'in_flight');
    progressed = applyTransition(progressed, storyCreate.stepId, 'succeeded', {
      issueKey: 'PROJ-101',
    });

    const allowed = transitionStep(progressed, childLink.stepId, 'in_flight', {
      approvalId: 'approval-test',
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('planPayloadHash stability across step execution', () => {
  it('ignores step state, attempts and approvalId so retries keep the same approval hash', () => {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const hashBefore = planPayloadHash(plan);
    const createStep = plan.steps[0];
    expect(createStep).toBeDefined();
    if (createStep === undefined) {
      return;
    }

    let current = applyTransition(plan, createStep.stepId, 'in_flight', {
      approvalId: 'approval-first',
    });
    expect(planPayloadHash(current)).toBe(hashBefore);

    current = applyTransition(current, createStep.stepId, 'failed');
    expect(planPayloadHash(current)).toBe(hashBefore);

    current = applyTransition(current, createStep.stepId, 'in_flight', {
      approvalId: 'approval-second',
    });
    expect(planPayloadHash(current)).toBe(hashBefore);
  });
});

describe('unknown outcome of a sent step', () => {
  function unknownCreatePlan(): { plan: PublishPlan; stepId: string } {
    const plan = buildPublishPlan({ planId: 'plan-a', board: testBoard, drafts: [sampleDraft()] });
    const createStep = plan.steps[0];
    if (createStep === undefined) {
      throw new Error('plan has no create step');
    }
    const inFlight = applyTransition(plan, createStep.stepId, 'in_flight');
    return {
      plan: applyTransition(inFlight, createStep.stepId, 'unknown'),
      stepId: createStep.stepId,
    };
  }

  function decisionFor(kind: 'confirm_match' | 'confirm_absent_then_retry') {
    const assessment = assessRecovery(
      { stepId: 'draft-1:create', step: 'create', state: 'unknown' },
      {
        provider: 'local_md',
        projectKey: 'PROJ',
        reporterAccountId: 'user-1',
        summary: 'Do the thing',
      },
      [
        {
          provider: 'local_md',
          issueKey: 'PROJ-5',
          projectKey: 'PROJ',
          reporterAccountId: 'user-1',
          summary: 'Do the thing',
          createdAt: new Date('2026-01-01T11:50:00.000Z'),
        },
      ],
      new Date('2026-01-01T12:00:00.000Z'),
    );
    if (!assessment.ok) {
      throw new Error(assessment.error.message);
    }
    const decision = validateRecoveryDecision(
      assessment.value,
      kind === 'confirm_match' ? { kind, issueKey: 'PROJ-5' } : { kind },
    );
    if (!decision.ok) {
      throw new Error(decision.error.message);
    }
    return decision.value;
  }

  it('moves an in flight step to unknown without losing its idempotency key', () => {
    const { plan, stepId } = unknownCreatePlan();
    const step = plan.steps.find((candidate) => candidate.stepId === stepId);
    expect(step?.state).toBe('unknown');
    expect(step?.idempotencyKey).toBe(deriveIdempotencyKey('plan-a', 'draft-1', 'create'));
  });

  it('refuses to leave unknown without a recovery decision', () => {
    const { plan, stepId } = unknownCreatePlan();
    for (const next of ['succeeded', 'failed', 'in_flight'] as const) {
      const result = transitionStep(plan, stepId, next, {
        issueKey: 'PROJ-5',
        approvalId: 'approval-test',
      });
      expect(result.ok).toBe(false);
    }
  });

  it('holds back every other step while a step is unknown', () => {
    const { plan } = unknownCreatePlan();
    expect(nextExecutableStep(plan)).toBeNull();
  });

  it('records the confirmed issue when a recovery decision matches an existing issue', () => {
    const { plan, stepId } = unknownCreatePlan();
    const result = transitionStep(plan, stepId, 'succeeded', {
      recoveryDecision: decisionFor('confirm_match'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const step = result.value.steps.find((candidate) => candidate.stepId === stepId);
    expect(step?.state).toBe('succeeded');
    expect(step?.issueKey).toBe('PROJ-5');
  });

  it('allows a retry only after the human confirms the issue is absent', () => {
    const { plan, stepId } = unknownCreatePlan();
    const mismatched = transitionStep(plan, stepId, 'failed', {
      recoveryDecision: decisionFor('confirm_match'),
    });
    expect(mismatched.ok).toBe(false);

    const failed = transitionStep(plan, stepId, 'failed', {
      recoveryDecision: decisionFor('confirm_absent_then_retry'),
    });
    expect(failed.ok).toBe(true);
  });
});
