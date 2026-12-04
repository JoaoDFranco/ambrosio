// SPDX-License-Identifier: Apache-2.0
// Orchestration plan lifecycle, content hash and human approval binding.

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import { MODEL_CLASSES, type ModelClass, type OrchestrationPlan } from '@ambrosio/schemas';

export { MODEL_CLASSES, type ModelClass };

/** Default chosen: persistence schema leaves status vocabulary open until wired. */
export const PLAN_STATUSES = ['proposed', 'approved', 'rejected', 'stale', 'superseded'] as const;

export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type PlanDiff = {
  readonly addedSteps: readonly string[];
  readonly removedSteps: readonly string[];
  readonly changedSteps: readonly { readonly stepId: string; readonly fields: readonly string[] }[];
  readonly expectedPrsChanged: boolean;
  readonly prEdgesChanged: boolean;
  readonly featureFlagPlanChanged: boolean;
  readonly dossierHashChanged: boolean;
  /**
   * True only when the full plan content is byte-identical, including plan id, risks,
   * questions, estimate and policy bundle hash, which have no dedicated change field.
   */
  readonly isUnchanged: boolean;
};

export type Plan = OrchestrationPlan & {
  readonly status: PlanStatus;
  readonly approvalId: string | null;
  readonly previousPlanId: string | null;
  readonly amendmentReason: string | null;
  readonly amendmentDiff: PlanDiff | null;
};

export type PlanApprovalReceipt = {
  readonly approvalId: string;
  readonly payloadHash: string;
};

export type PlanValidationReport = {
  readonly isValid: boolean;
  readonly planHash: string;
  readonly violations: readonly PlanViolation[];
};

export type PlanViolationCode =
  | 'dossier_hash_mismatch'
  | 'dossier_not_confirmed'
  | 'dossier_stale'
  | 'blocking_question_open'
  | 'unknown_agent'
  | 'trial_agent_not_named'
  | 'required_agent_missing'
  | 'excluded_agent_present'
  | 'cycle'
  | 'unknown_dependency'
  | 'duplicate_step_id'
  | 'gate_removed'
  | 'over_budget'
  | 'concurrency_exceeded'
  | 'pr_edge_conflict'
  | 'invalid_model_class'
  | 'invalid_step_mode';

export type PlanViolation = {
  readonly code: PlanViolationCode;
  readonly rule: string;
  readonly stepId?: string;
  readonly message: string;
  readonly details?: readonly string[];
};

const APPROVAL_METADATA_KEYS = ['status', 'approvalId'] as const;

function planHashPayload(plan: Plan): OrchestrationPlan {
  const payload: Record<string, unknown> = { ...plan };
  for (const key of APPROVAL_METADATA_KEYS) {
    delete payload[key];
  }
  return payload as OrchestrationPlan;
}

/** Hashes plan content excluding status and approval metadata. */
export function computePlanHash(plan: Plan): string {
  return hashPayload(planHashPayload(plan));
}

function transitionConflict(message: string): Result<never, AppError> {
  return err(appError('conflict', message));
}

/** Moves a proposed plan to approved when validation and receipt match the plan hash. */
export function approvePlan(
  plan: Plan,
  receipt: PlanApprovalReceipt,
  report: PlanValidationReport,
): Result<Plan, AppError> {
  if (plan.status !== 'proposed') {
    return transitionConflict('only a proposed plan can be approved');
  }

  const planHash = computePlanHash(plan);
  if (!report.isValid || report.planHash !== planHash) {
    return err(
      appError('precondition_failed', 'plan validation must pass before approval', {
        violations: report.violations,
      }),
    );
  }
  if (receipt.payloadHash !== planHash) {
    return err(appError('approval_invalid', 'approval receipt payload hash does not match plan'));
  }

  return ok(
    Object.freeze({
      ...plan,
      status: 'approved' as const,
      approvalId: receipt.approvalId,
    }),
  );
}

/** Marks a proposed or approved plan stale. */
export function markPlanStale(plan: Plan): Result<Plan, AppError> {
  if (plan.status !== 'proposed' && plan.status !== 'approved') {
    return transitionConflict('only a proposed or approved plan can become stale');
  }
  return ok(Object.freeze({ ...plan, status: 'stale' as const }));
}

/** Rejects a proposed plan. */
export function rejectPlan(plan: Plan): Result<Plan, AppError> {
  if (plan.status !== 'proposed') {
    return transitionConflict('only a proposed plan can be rejected');
  }
  return ok(Object.freeze({ ...plan, status: 'rejected' as const }));
}
