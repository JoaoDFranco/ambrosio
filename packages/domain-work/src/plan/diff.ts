// SPDX-License-Identifier: Apache-2.0
// Deterministic comparison of orchestration plans for amendments.

import type { OrchestrationPlan } from '@ambrosio/schemas';

import { computePlanHash, type Plan, type PlanDiff } from './plan';

export type { PlanDiff };

const STEP_COMPARE_FIELDS = [
  'role',
  'blueprint',
  'modelClass',
  'repo',
  'mode',
  'dependsOn',
  'budget',
  'opensPr',
] as const;

type StepCompareField = (typeof STEP_COMPARE_FIELDS)[number];

function stepById(plan: OrchestrationPlan): Map<string, OrchestrationPlan['steps'][number]> {
  return new Map(plan.steps.map((step) => [step.id, step]));
}

function normaliseDependsOn(values: readonly string[]): readonly string[] {
  return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function fieldChanged(
  left: OrchestrationPlan['steps'][number],
  right: OrchestrationPlan['steps'][number],
  field: StepCompareField,
): boolean {
  switch (field) {
    case 'dependsOn': {
      const leftDeps = normaliseDependsOn(left.dependsOn);
      const rightDeps = normaliseDependsOn(right.dependsOn);
      return hashJson(leftDeps) !== hashJson(rightDeps);
    }
    case 'budget': {
      const leftMinutes = left.budget?.minutes ?? null;
      const rightMinutes = right.budget?.minutes ?? null;
      return leftMinutes !== rightMinutes;
    }
    case 'repo':
      return (left.repo ?? null) !== (right.repo ?? null);
    case 'mode':
      return (left.mode ?? null) !== (right.mode ?? null);
    case 'opensPr':
      return (left.opensPr ?? null) !== (right.opensPr ?? null);
    case 'role':
      return left.role !== right.role;
    case 'blueprint':
      return left.blueprint !== right.blueprint;
    case 'modelClass':
      return left.modelClass !== right.modelClass;
  }
}

function hashJson(value: unknown): string {
  return JSON.stringify(value);
}

function compareJson(left: unknown, right: unknown): boolean {
  return hashJson(left) !== hashJson(right);
}

function orchestrationContentHash(plan: OrchestrationPlan): string {
  const withMetadata: Plan = {
    ...plan,
    status: 'proposed',
    approvalId: null,
    previousPlanId: null,
    amendmentReason: null,
    amendmentDiff: null,
  };
  return computePlanHash(withMetadata);
}

/** Lists added, removed and changed steps in stable step-id order. */
export function diffPlans(previous: OrchestrationPlan, next: OrchestrationPlan): PlanDiff {
  const previousSteps = stepById(previous);
  const nextSteps = stepById(next);
  const stepIds = [...new Set([...previousSteps.keys(), ...nextSteps.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const addedSteps: string[] = [];
  const removedSteps: string[] = [];
  const changedSteps: { stepId: string; fields: string[] }[] = [];

  for (const stepId of stepIds) {
    const before = previousSteps.get(stepId);
    const after = nextSteps.get(stepId);
    if (before === undefined && after !== undefined) {
      addedSteps.push(stepId);
      continue;
    }
    if (before !== undefined && after === undefined) {
      removedSteps.push(stepId);
      continue;
    }
    if (before === undefined || after === undefined) {
      continue;
    }
    const fields: string[] = [];
    for (const field of STEP_COMPARE_FIELDS) {
      if (fieldChanged(before, after, field)) {
        fields.push(field);
      }
    }
    if (fields.length > 0) {
      changedSteps.push({ stepId, fields });
    }
  }

  const expectedPrsChanged = compareJson(previous.expectedPrs, next.expectedPrs);
  const prEdgesChanged = compareJson(previous.prEdges, next.prEdges);
  const featureFlagPlanChanged = compareJson(
    previous.featureFlagPlan ?? null,
    next.featureFlagPlan ?? null,
  );
  const dossierHashChanged = previous.intake.dossierHash !== next.intake.dossierHash;

  const contentHashMatches = orchestrationContentHash(previous) === orchestrationContentHash(next);

  const isUnchanged =
    contentHashMatches &&
    addedSteps.length === 0 &&
    removedSteps.length === 0 &&
    changedSteps.length === 0 &&
    !expectedPrsChanged &&
    !prEdgesChanged &&
    !featureFlagPlanChanged &&
    !dossierHashChanged;

  return Object.freeze({
    addedSteps: Object.freeze(addedSteps),
    removedSteps: Object.freeze(removedSteps),
    changedSteps: Object.freeze(
      changedSteps.map((entry) =>
        Object.freeze({ stepId: entry.stepId, fields: Object.freeze([...entry.fields]) }),
      ),
    ),
    expectedPrsChanged,
    prEdgesChanged,
    featureFlagPlanChanged,
    dossierHashChanged,
    isUnchanged,
  });
}

/** Builds a proposed amendment that references the approved plan and never auto-approves. */
export function createAmendment(approvedPlan: Plan, nextPlan: Plan, reason: string): Plan {
  const diff = diffPlans(approvedPlan, nextPlan);
  return Object.freeze({
    ...nextPlan,
    status: 'proposed' as const,
    approvalId: null,
    previousPlanId: approvedPlan.planId,
    amendmentReason: reason,
    amendmentDiff: diff,
  });
}
