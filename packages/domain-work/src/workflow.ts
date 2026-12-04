// SPDX-License-Identifier: Apache-2.0
// Workflow graph validation, mandatory prefixes and step effect classification.

import { WORKFLOW_STEP_KINDS, type WorkflowDefinition, type WorkflowStep } from '@ambrosio/schemas';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { type GateKind, type MandatoryGateKind, MANDATORY_GATE_KINDS } from './gate';

export const IMPLEMENTATION_WORKFLOWS = [
  'feature-task',
  'spike',
  'investigation',
  'bugfix',
  'cleanup',
  'production-change',
  'doc-writing',
  'epic-planning',
] as const;

export type ImplementationWorkflowKey = (typeof IMPLEMENTATION_WORKFLOWS)[number];

export const IMPLEMENTATION_PREFIX = [
  'intake',
  'confirm-spec',
  'orchestrate',
  'approve-plan',
] as const;

export type ImplementationPrefixStepId = (typeof IMPLEMENTATION_PREFIX)[number];

export const READ_ONLY_ACTIONS = [
  'ticket.snapshot',
  'ticket.sync-spec',
  'intake.precompute',
  'repo.test-and-lint',
  'repo.reference-check',
  'infra.dry-run',
] as const;

export type ReadOnlyAction = (typeof READ_ONLY_ACTIONS)[number];

export type StepEffect = 'read_only' | 'worktree' | 'external';

const READ_ONLY_ACTION_SET: ReadonlySet<string> = new Set(READ_ONLY_ACTIONS);

const IMPLEMENTATION_WORKFLOW_SET: ReadonlySet<string> = new Set(IMPLEMENTATION_WORKFLOWS);

const EXTERNAL_ACTION_PREFIXES = ['github.', 'ticket.', 'slack.'] as const;

export type StepEffectInput =
  | {
      readonly kind: 'agent';
      readonly mode: string | null;
      readonly readOnly: boolean;
    }
  | {
      readonly kind: 'deterministic';
      readonly action: string;
      readonly readOnly: boolean;
    }
  | { readonly kind: 'gate' }
  | { readonly kind: 'wait' };

function isKnownStepKind(kind: string): kind is WorkflowStep['kind'] {
  return (WORKFLOW_STEP_KINDS as readonly string[]).includes(kind);
}

function stepViolations(step: WorkflowStep, priorOutputs: ReadonlySet<string>): string[] {
  const violations: string[] = [];
  const stepId = step.id;
  if (!isKnownStepKind(step.kind)) {
    violations.push(stepId);
    return violations;
  }
  switch (step.kind) {
    case 'agent': {
      const hasBlueprint = 'blueprint' in step && step.blueprint !== undefined;
      const hasUses = 'uses' in step && step.uses !== undefined;
      if (!hasBlueprint && !hasUses) {
        violations.push(stepId);
      }
      if (hasBlueprint && hasUses) {
        violations.push(stepId);
      }
      break;
    }
    case 'deterministic': {
      if (step.action.length === 0) {
        violations.push(stepId);
      }
      break;
    }
    case 'wait': {
      if (step.until === undefined || step.until.length === 0) {
        violations.push(stepId);
      }
      break;
    }
    case 'gate':
      break;
    default: {
      const _exhaustive: never = step;
      return _exhaustive;
    }
  }
  if ('inputs' in step && step.inputs !== undefined) {
    for (const input of step.inputs) {
      if (!priorOutputs.has(input)) {
        violations.push(stepId);
      }
    }
  }
  return violations;
}

function collectOutputs(step: WorkflowStep): readonly string[] {
  if ('outputs' in step && step.outputs !== undefined) {
    return step.outputs;
  }
  return [];
}

function detectCycle(
  stepIds: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
): string[] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycleMembers = new Set<string>();

  const visit = (id: string, stack: string[]): void => {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      if (start >= 0) {
        for (let i = start; i < stack.length; i += 1) {
          const member = stack[i];
          if (member !== undefined) {
            cycleMembers.add(member);
          }
        }
      }
      cycleMembers.add(id);
      return;
    }
    visiting.add(id);
    const nextStack = [...stack, id];
    const deps = edges.get(id) ?? [];
    for (const dep of deps) {
      visit(dep, nextStack);
    }
    visiting.delete(id);
    visited.add(id);
  };

  for (const id of stepIds) {
    visit(id, []);
  }
  return [...cycleMembers];
}

function buildDependencyEdges(steps: readonly WorkflowStep[]): Map<string, string[]> {
  const outputsByStep = new Map<string, readonly string[]>();
  const outputToStep = new Map<string, string>();
  for (const step of steps) {
    outputsByStep.set(step.id, collectOutputs(step));
    for (const output of collectOutputs(step)) {
      outputToStep.set(output, step.id);
    }
  }
  const edges = new Map<string, string[]>();
  for (const step of steps) {
    const deps: string[] = [];
    if ('inputs' in step && step.inputs !== undefined) {
      for (const input of step.inputs) {
        const producer = outputToStep.get(input);
        if (producer !== undefined && producer !== step.id) {
          deps.push(producer);
        }
      }
    }
    edges.set(step.id, deps);
  }
  return edges;
}

const PREFIX_AGENT_STEP_IDS: ReadonlySet<string> = new Set([
  IMPLEMENTATION_PREFIX[0],
  IMPLEMENTATION_PREFIX[2],
]);

const PREFIX_GATE_STEP_IDS: ReadonlySet<string> = new Set([
  IMPLEMENTATION_PREFIX[1],
  IMPLEMENTATION_PREFIX[3],
]);

function prefixMatchesImplementation(steps: readonly WorkflowStep[]): boolean {
  if (steps.length < IMPLEMENTATION_PREFIX.length) {
    return false;
  }
  for (let i = 0; i < IMPLEMENTATION_PREFIX.length; i += 1) {
    const expectedId = IMPLEMENTATION_PREFIX[i];
    const step = steps[i];
    if (expectedId === undefined || step === undefined || step.id !== expectedId) {
      return false;
    }
    if (PREFIX_AGENT_STEP_IDS.has(expectedId) && step.kind !== 'agent') {
      return false;
    }
    if (PREFIX_GATE_STEP_IDS.has(expectedId) && step.kind !== 'gate') {
      return false;
    }
  }
  return true;
}

export type ValidateWorkflowOptions = {
  readonly selectedForImplementation?: boolean;
};

export function isImplementationWorkflowKey(key: string): key is ImplementationWorkflowKey {
  return IMPLEMENTATION_WORKFLOW_SET.has(key);
}

/** Validates workflow structure: kinds, ids, inputs, acyclic graph and implementation prefix. */
export function validateWorkflow(
  definition: WorkflowDefinition,
  options?: ValidateWorkflowOptions,
): Result<void, AppError> {
  const steps = definition.spec.steps;
  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  for (const step of steps) {
    if (seen.has(step.id)) {
      duplicateIds.push(step.id);
    }
    seen.add(step.id);
  }
  if (duplicateIds.length > 0) {
    const unique = [...new Set(duplicateIds)].sort();
    return err(appError('validation_failed', `duplicate step ids: ${unique.join(', ')}`));
  }

  const violations: string[] = [];
  const priorOutputs = new Set<string>();
  for (const step of steps) {
    if (!isKnownStepKind(step.kind)) {
      violations.push(step.id);
      continue;
    }
    violations.push(...stepViolations(step, priorOutputs));
    for (const output of collectOutputs(step)) {
      priorOutputs.add(output);
    }
  }

  const edges = buildDependencyEdges(steps);
  const cycleIds = detectCycle(
    steps.map((step) => step.id),
    edges,
  );
  violations.push(...cycleIds);

  const uniqueViolations = [...new Set(violations)].sort();
  if (uniqueViolations.length > 0) {
    return err(
      appError('validation_failed', `invalid workflow steps: ${uniqueViolations.join(', ')}`),
    );
  }

  const requiresImplementationPrefix =
    options?.selectedForImplementation === true ||
    isImplementationWorkflowKey(definition.metadata.key);
  if (requiresImplementationPrefix && !prefixMatchesImplementation(steps)) {
    return err(
      appError(
        'validation_failed',
        `implementation workflow missing mandatory prefix: ${IMPLEMENTATION_PREFIX.join(', ')}`,
      ),
    );
  }

  return ok(undefined);
}

function gateKindForStep(step: WorkflowStep): GateKind | null {
  if (step.kind !== 'gate') {
    return null;
  }
  if (step.approvalAction === 'intake.confirm') {
    return 'spec_confirmation';
  }
  if (step.approvalAction === 'plan.approve') {
    return 'plan_approval';
  }
  if (step.approvalAction === 'github.pr.create') {
    return 'pr_open';
  }
  if (step.id === 'confirm-spec') {
    return 'spec_confirmation';
  }
  if (step.id === 'approve-plan' || step.id === 'approve-impl-plan') {
    return 'plan_approval';
  }
  if (step.id === 'approve-pr') {
    return 'pr_open';
  }
  if (step.id === 'approve-learning') {
    return 'learning_approval';
  }
  if (step.id.includes('amendment')) {
    return 'plan_amendment';
  }
  return 'external_write';
}

function mandatoryGateKindsIn(definition: WorkflowDefinition): ReadonlySet<MandatoryGateKind> {
  const kinds = new Set<MandatoryGateKind>();
  for (const step of definition.spec.steps) {
    if (step.kind !== 'gate') {
      continue;
    }
    const kind = gateKindForStep(step);
    if (kind !== null && (MANDATORY_GATE_KINDS as readonly string[]).includes(kind)) {
      kinds.add(kind as MandatoryGateKind);
    }
  }
  return kinds;
}

function isMandatoryTemplateStep(step: WorkflowStep): boolean {
  if (step.mandatory === true) {
    return true;
  }
  if ((IMPLEMENTATION_PREFIX as readonly string[]).includes(step.id)) {
    return true;
  }
  if (step.kind === 'gate') {
    const kind = gateKindForStep(step);
    if (kind !== null && (MANDATORY_GATE_KINDS as readonly string[]).includes(kind)) {
      return true;
    }
  }
  return false;
}

/** Rejects adapted graphs that drop or retype mandatory template steps or mandatory gate kinds. */
export function assertMandatoryGatesPreserved(
  template: WorkflowDefinition,
  adapted: WorkflowDefinition,
): Result<void, AppError> {
  const adaptedById = new Map(adapted.spec.steps.map((step) => [step.id, step]));
  const removed: string[] = [];
  for (const step of template.spec.steps) {
    if (!isMandatoryTemplateStep(step)) {
      continue;
    }
    const match = adaptedById.get(step.id);
    if (match === undefined || match.kind !== step.kind) {
      removed.push(step.id);
      continue;
    }
    if (step.kind === 'gate' && gateKindForStep(match) !== gateKindForStep(step)) {
      removed.push(step.id);
    }
  }
  const templateKinds = mandatoryGateKindsIn(template);
  const adaptedKinds = mandatoryGateKindsIn(adapted);
  for (const kind of templateKinds) {
    if (!adaptedKinds.has(kind)) {
      removed.push(kind);
    }
  }
  if (removed.length > 0) {
    const unique = [...new Set(removed)].sort();
    return err(
      appError('invariant_violated', `mandatory steps or gates removed: ${unique.join(', ')}`),
    );
  }
  return ok(undefined);
}

function isExternalAction(action: string): boolean {
  return EXTERNAL_ACTION_PREFIXES.some((prefix) => action.startsWith(prefix));
}

/** Classifies side effects for admission and plan binding checks. */
export function classifyStepEffect(input: StepEffectInput): StepEffect {
  switch (input.kind) {
    case 'agent': {
      const mode = input.mode?.toLowerCase() ?? '';
      if (mode === 'ask' || mode === 'plan') {
        return 'read_only';
      }
      return 'worktree';
    }
    case 'deterministic': {
      if (READ_ONLY_ACTION_SET.has(input.action)) {
        return 'read_only';
      }
      if (isExternalAction(input.action)) {
        return 'external';
      }
      return 'worktree';
    }
    case 'gate':
    case 'wait':
      return 'read_only';
    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}

export function effectInputFromWorkflowStep(step: WorkflowStep): StepEffectInput {
  switch (step.kind) {
    case 'agent':
      return {
        kind: 'agent',
        mode: step.mode ?? null,
        readOnly: step.readOnly === true,
      };
    case 'deterministic':
      return {
        kind: 'deterministic',
        action: step.action,
        readOnly: step.readOnly === true,
      };
    case 'gate':
      return { kind: 'gate' };
    case 'wait':
      return { kind: 'wait' };
    default: {
      const _exhaustive: never = step;
      return _exhaustive;
    }
  }
}

export { MANDATORY_GATE_KINDS };
