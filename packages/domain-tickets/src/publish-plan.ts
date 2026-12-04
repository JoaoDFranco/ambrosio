// SPDX-License-Identifier: Apache-2.0
// Ordered, resumable ticket publish operation plan with stable idempotency keys.

import {
  assertNever,
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';

import type { ValidatedRecoveryDecision } from './recovery';

/** Default chosen: optional ambrosio traceability label is off unless the caller opts in. */
export const DEFAULT_ADD_AMBROSIO_LABEL = false;

export type OperationStep = 'create' | 'link_parent' | 'place' | 'verify';

export type OperationStepState = 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'unknown';

export type PlanPlacementChoice =
  | { readonly kind: 'iteration'; readonly iterationId: string }
  | { readonly kind: 'backlog' }
  | { readonly kind: 'none' };

export type BoardFilterCondition =
  | { readonly kind: 'project'; readonly projectKey: string }
  | { readonly kind: 'component'; readonly componentId: string }
  | { readonly kind: 'label'; readonly label: string }
  | { readonly kind: 'unevaluable'; readonly description: string };

/** The board chosen for placement; part of the approved plan content. */
export type PlanBoard = {
  readonly boardId: string;
  readonly filterConditions: readonly BoardFilterCondition[];
};

export type PlanDraftPayload = {
  readonly draftId: string;
  readonly parentDraftId?: string | null;
  readonly parentIssueKey?: string | null;
  readonly renderedPayload: unknown;
  readonly fieldValues: Readonly<Record<string, unknown>>;
  readonly placement: PlanPlacementChoice;
};

export type BuildPublishPlanInput = {
  readonly planId: string;
  readonly board: PlanBoard;
  readonly drafts: readonly PlanDraftPayload[];
  readonly addAmbrosioLabel?: boolean;
};

export type PublishStep = {
  readonly stepId: string;
  readonly draftId: string;
  readonly step: OperationStep;
  readonly idempotencyKey: string;
  readonly state: OperationStepState;
  readonly attempts: number;
  readonly dependsOn: readonly string[];
  readonly approvalId?: string;
  readonly issueKey?: string;
};

export type PublishPlan = {
  readonly planId: string;
  readonly addAmbrosioLabel: boolean;
  readonly board: PlanBoard;
  readonly drafts: readonly PlanDraftPayload[];
  readonly steps: readonly PublishStep[];
};

export type PartialFailureSummary = {
  readonly existingIssueKeys: readonly string[];
  readonly failedSteps: readonly PublishStep[];
  readonly notExecutedSteps: readonly PublishStep[];
  readonly cleanupChecklist: readonly string[];
};

function publishStepId(draftId: string, step: OperationStep): string {
  return `${draftId}:${step}`;
}

function hasParentLink(draft: PlanDraftPayload): boolean {
  const parentDraft = draft.parentDraftId;
  const parentKey = draft.parentIssueKey;
  return (
    (parentDraft !== undefined && parentDraft !== null && parentDraft !== '') ||
    (parentKey !== undefined && parentKey !== null && parentKey !== '')
  );
}

function linkParentDependsOn(
  draft: PlanDraftPayload,
  draftById: ReadonlyMap<string, PlanDraftPayload>,
  ownCreateId: string,
): readonly string[] {
  const deps: string[] = [ownCreateId];
  const parentDraftId = draft.parentDraftId;
  if (parentDraftId !== undefined && parentDraftId !== null && parentDraftId !== '') {
    if (draftById.has(parentDraftId)) {
      deps.push(publishStepId(parentDraftId, 'create'));
    }
  }
  return deps;
}

function placementDependsOn(draft: PlanDraftPayload, ownCreateId: string): readonly string[] {
  if (!hasParentLink(draft)) {
    return [ownCreateId];
  }
  return [ownCreateId, publishStepId(draft.draftId, 'link_parent')];
}

function baseStep(
  planId: string,
  draftId: string,
  step: OperationStep,
  dependsOn: readonly string[],
): PublishStep {
  return {
    stepId: publishStepId(draftId, step),
    draftId,
    step,
    idempotencyKey: deriveIdempotencyKey(planId, draftId, step),
    state: 'pending',
    attempts: 0,
    dependsOn,
  };
}

/** Stable idempotency key for a plan step; independent of attempts and wall clock. */
export function deriveIdempotencyKey(planId: string, draftId: string, step: OperationStep): string {
  return hashPayload({ planId, draftId, step });
}

/** Builds the fixed create → link_parent → placement sequence for each draft in the plan. */
export function buildPublishPlan(input: BuildPublishPlanInput): PublishPlan {
  const addAmbrosioLabel = input.addAmbrosioLabel ?? DEFAULT_ADD_AMBROSIO_LABEL;
  const draftById = new Map(input.drafts.map((draft) => [draft.draftId, draft]));
  const steps: PublishStep[] = [];

  for (const draft of input.drafts) {
    const createId = publishStepId(draft.draftId, 'create');
    steps.push(baseStep(input.planId, draft.draftId, 'create', []));

    if (hasParentLink(draft)) {
      steps.push(
        baseStep(
          input.planId,
          draft.draftId,
          'link_parent',
          linkParentDependsOn(draft, draftById, createId),
        ),
      );
    }

    const placementDeps = placementDependsOn(draft, createId);
    switch (draft.placement.kind) {
      case 'iteration':
      case 'backlog':
        steps.push(baseStep(input.planId, draft.draftId, 'place', placementDeps));
        break;
      case 'none':
        break;
      default:
        assertNever(draft.placement);
    }
  }

  return {
    planId: input.planId,
    addAmbrosioLabel,
    board: input.board,
    drafts: input.drafts,
    steps,
  };
}

const ALLOWED_TRANSITIONS: Readonly<Record<OperationStepState, readonly OperationStepState[]>> = {
  pending: ['in_flight'],
  in_flight: ['succeeded', 'failed', 'unknown'],
  failed: ['in_flight'],
  unknown: ['succeeded', 'failed'],
  succeeded: [],
};

function stepById(plan: PublishPlan, stepId: string): PublishStep | undefined {
  return plan.steps.find((candidate) => candidate.stepId === stepId);
}

function dependenciesSucceeded(plan: PublishPlan, step: PublishStep): boolean {
  return step.dependsOn.every((depId) => {
    const dep = stepById(plan, depId);
    return dep !== undefined && dep.state === 'succeeded';
  });
}

/**
 * Applies a legal state transition; retries reuse the same idempotency key. A sent request whose
 * outcome was not observed becomes unknown and leaves that state only through a validated
 * recovery decision (see `resolveUnknownStep`).
 */
export function transitionStep(
  plan: PublishPlan,
  targetStepId: string,
  nextState: OperationStepState,
  patch?: Readonly<{
    approvalId?: string;
    issueKey?: string;
    recoveryDecision?: ValidatedRecoveryDecision;
  }>,
): Result<PublishPlan, AppError> {
  const current = stepById(plan, targetStepId);
  if (current === undefined) {
    return err(appError('not_found', 'publish step not found', { stepId: targetStepId }));
  }

  if (!ALLOWED_TRANSITIONS[current.state].includes(nextState)) {
    return err(
      appError('invariant_violated', 'illegal publish step transition', {
        stepId: targetStepId,
        from: current.state,
        to: nextState,
      }),
    );
  }

  if (current.state === 'unknown') {
    const decision = patch?.recoveryDecision;
    const allowed =
      decision !== undefined &&
      ((nextState === 'succeeded' && decision.kind === 'confirm_match') ||
        (nextState === 'failed' && decision.kind === 'confirm_absent_then_retry'));
    if (!allowed) {
      return err(
        appError('invariant_violated', 'an unknown step needs a matching recovery decision', {
          stepId: targetStepId,
          to: nextState,
        }),
      );
    }
  }

  if (nextState === 'in_flight' && !dependenciesSucceeded(plan, current)) {
    return err(
      appError('invariant_violated', 'publish step dependencies not satisfied', {
        stepId: targetStepId,
      }),
    );
  }

  const resolvedApprovalId = patch?.approvalId ?? current.approvalId;
  if (nextState === 'in_flight') {
    if (resolvedApprovalId === undefined || resolvedApprovalId === '') {
      return err(
        appError('approval_invalid', 'publish step requires approval before in_flight', {
          stepId: targetStepId,
        }),
      );
    }
  }

  const resolvedIssueKey =
    patch?.issueKey ??
    (patch?.recoveryDecision?.kind === 'confirm_match'
      ? patch.recoveryDecision.issueKey
      : undefined) ??
    current.issueKey;
  if (
    nextState === 'succeeded' &&
    current.step === 'create' &&
    (resolvedIssueKey === undefined || resolvedIssueKey === '')
  ) {
    return err(
      appError('invariant_violated', 'a succeeded create step requires an issue key', {
        stepId: targetStepId,
      }),
    );
  }

  const attempts = nextState === 'in_flight' ? current.attempts + 1 : current.attempts;

  const updatedSteps = plan.steps.map((step) => {
    if (step.stepId !== targetStepId) {
      return step;
    }
    return {
      ...step,
      state: nextState,
      attempts,
      approvalId: resolvedApprovalId ?? step.approvalId,
      issueKey: resolvedIssueKey,
    };
  });

  return ok({ ...plan, steps: updatedSteps });
}

/**
 * Returns the next pending step whose dependencies succeeded, or null after any failure or while
 * a step is in flight or unknown, so an unknown outcome is recovered before anything else runs.
 */
export function nextExecutableStep(plan: PublishPlan): PublishStep | null {
  if (
    plan.steps.some(
      (step) => step.state === 'failed' || step.state === 'in_flight' || step.state === 'unknown',
    )
  ) {
    return null;
  }
  for (const step of plan.steps) {
    if (step.state !== 'pending') {
      continue;
    }
    if (dependenciesSucceeded(plan, step)) {
      return step;
    }
  }
  return null;
}

function canonicalPlanContent(plan: PublishPlan): unknown {
  return {
    planId: plan.planId,
    addAmbrosioLabel: plan.addAmbrosioLabel,
    board: {
      boardId: plan.board.boardId,
      filterConditions: plan.board.filterConditions,
    },
    drafts: plan.drafts.map((draft) => ({
      draftId: draft.draftId,
      parentDraftId: draft.parentDraftId ?? null,
      parentIssueKey: draft.parentIssueKey ?? null,
      renderedPayload: draft.renderedPayload,
      fieldValues: draft.fieldValues,
      placement: draft.placement,
    })),
  };
}

/** Hash of plan content used for approval binding; excludes volatile step state. */
export function planPayloadHash(plan: PublishPlan): string {
  return hashPayload(canonicalPlanContent(plan));
}

/** Ensures the plan still matches an issued approval hash. */
export function assertApprovedPayload(
  plan: PublishPlan,
  approvedHash: string,
): Result<PublishPlan, AppError> {
  if (planPayloadHash(plan) !== approvedHash) {
    return err(appError('approval_invalid', 'plan payload hash does not match approval'));
  }
  return ok(plan);
}

/** Summarises partial progress after a failed step; never proposes deletion. */
export function summarisePartialFailure(plan: PublishPlan): PartialFailureSummary {
  const existingIssueKeys: string[] = [];
  for (const step of plan.steps) {
    if (step.step === 'create' && step.state === 'succeeded' && step.issueKey !== undefined) {
      existingIssueKeys.push(step.issueKey);
    }
  }

  const failedSteps = plan.steps.filter((step) => step.state === 'failed');
  if (failedSteps.length === 0) {
    return { existingIssueKeys, failedSteps: [], notExecutedSteps: [], cleanupChecklist: [] };
  }

  const notExecutedSteps = plan.steps.filter((step) => step.state === 'pending');

  const cleanupChecklist = existingIssueKeys.map(
    (issueKey) =>
      `Review issue ${issueKey} at the ticket provider and reconcile remaining publish steps manually.`,
  );

  return { existingIssueKeys, failedSteps, notExecutedSteps, cleanupChecklist };
}
