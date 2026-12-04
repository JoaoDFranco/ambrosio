// SPDX-License-Identifier: Apache-2.0
// Deterministic orchestration plan validation against intake and roster context.

import { MODEL_CLASSES, PLAN_STEP_MODES, type PlanPrEdge, type PlanStep } from '@ambrosio/schemas';

import {
  computePlanHash,
  type Plan,
  type PlanValidationReport,
  type PlanViolation,
  type PlanViolationCode,
} from './plan';

export type ShadowTrialBinding = {
  readonly trialAgentKey: string;
  readonly trustedAgentKey: string;
  readonly role: string;
};

export type AgentRequestInput = {
  readonly agentKey: string;
  readonly mode: 'require' | 'exclude' | 'prefer';
};

export type InstalledAgentInput = {
  readonly agentKey: string;
  readonly status: 'trial' | 'trusted' | 'disabled';
};

export type PlanValidationContext = {
  readonly confirmedDossierHash: string;
  readonly dossierConfirmed: boolean;
  readonly isDossierStale: boolean;
  readonly openBlockingQuestions: number;
  readonly agentRequests: readonly AgentRequestInput[];
  readonly installedAgents: readonly InstalledAgentInput[];
  readonly namedTrialAgents: readonly string[];
  readonly shadowTrials?: readonly ShadowTrialBinding[];
  /** Step ids that must remain in the plan; roles and step kinds are not matched. */
  readonly mandatoryGates: readonly string[];
  readonly budgetLimitMinutes: number;
  readonly maxConcurrent: number;
  readonly prGraphEdges: readonly PlanPrEdge[];
};

const MODEL_CLASS_SET: ReadonlySet<string> = new Set(MODEL_CLASSES);
const STEP_MODE_SET: ReadonlySet<string> = new Set(PLAN_STEP_MODES);

function blueprintAgentKey(blueprint: string): string {
  const at = blueprint.indexOf('@');
  if (at === -1) {
    return blueprint;
  }
  return blueprint.slice(0, at);
}

function installByKey(
  agents: readonly InstalledAgentInput[],
): ReadonlyMap<string, InstalledAgentInput> {
  return new Map(agents.map((agent) => [agent.agentKey, agent]));
}

function violation(
  code: PlanViolationCode,
  message: string,
  stepId?: string,
  details?: readonly string[],
): PlanViolation {
  return Object.freeze({
    code,
    rule: code,
    stepId,
    message,
    details,
  });
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortViolations(violations: readonly PlanViolation[]): readonly PlanViolation[] {
  return [...violations].sort((left, right) => {
    const ruleOrder = compareCodePoints(left.rule, right.rule);
    if (ruleOrder !== 0) {
      return ruleOrder;
    }
    const stepOrder = compareCodePoints(left.stepId ?? '', right.stepId ?? '');
    if (stepOrder !== 0) {
      return stepOrder;
    }
    return compareCodePoints(left.message, right.message);
  });
}

function trustedPeerPresentForShadow(
  binding: ShadowTrialBinding,
  steps: readonly PlanStep[],
  installs: ReadonlyMap<string, InstalledAgentInput>,
): boolean {
  const trustedInstall = installs.get(binding.trustedAgentKey);
  if (trustedInstall === undefined || trustedInstall.status !== 'trusted') {
    return false;
  }
  return steps.some(
    (step) =>
      step.role === binding.role && blueprintAgentKey(step.blueprint) === binding.trustedAgentKey,
  );
}

function trialAgentAllowed(
  agentKey: string,
  step: PlanStep,
  ctx: PlanValidationContext,
  steps: readonly PlanStep[],
  installs: ReadonlyMap<string, InstalledAgentInput>,
): boolean {
  if (ctx.namedTrialAgents.includes(agentKey)) {
    return true;
  }
  const bindings = ctx.shadowTrials ?? [];
  return bindings.some(
    (binding) =>
      binding.trialAgentKey === agentKey &&
      step.role === binding.role &&
      trustedPeerPresentForShadow(binding, steps, installs),
  );
}

function collectAgentViolations(plan: Plan, ctx: PlanValidationContext): PlanViolation[] {
  const violations: PlanViolation[] = [];
  const installs = installByKey(ctx.installedAgents);
  // Waivers are plan content covered by the plan hash, so the human approval of that hash is
  // what confirms each waiver of a required agent.
  const waived = new Set((plan.waivers ?? []).map((entry) => entry.agent));
  const stepKeys = new Set(plan.steps.map((step) => blueprintAgentKey(step.blueprint)));

  for (const step of plan.steps) {
    const agentKey = blueprintAgentKey(step.blueprint);
    const install = installs.get(agentKey);
    if (install === undefined) {
      violations.push(violation('unknown_agent', `step uses unknown agent ${agentKey}`, step.id));
      continue;
    }
    if (install.status === 'disabled') {
      violations.push(violation('unknown_agent', `step uses disabled agent ${agentKey}`, step.id));
      continue;
    }
    if (
      install.status === 'trial' &&
      !trialAgentAllowed(agentKey, step, ctx, plan.steps, installs)
    ) {
      violations.push(
        violation(
          'trial_agent_not_named',
          `trial agent ${agentKey} is not named or paired in shadow mode`,
          step.id,
        ),
      );
    }
  }

  for (const request of ctx.agentRequests) {
    if (request.mode !== 'require') {
      continue;
    }
    if (stepKeys.has(request.agentKey) || waived.has(request.agentKey)) {
      continue;
    }
    violations.push(
      violation(
        'required_agent_missing',
        `required agent ${request.agentKey} is missing and not waived`,
      ),
    );
  }

  for (const request of ctx.agentRequests) {
    if (request.mode !== 'exclude') {
      continue;
    }
    for (const step of plan.steps) {
      if (blueprintAgentKey(step.blueprint) !== request.agentKey) {
        continue;
      }
      violations.push(
        violation(
          'excluded_agent_present',
          `excluded agent ${request.agentKey} appears in the plan`,
          step.id,
        ),
      );
    }
  }

  return violations;
}

function collectGraphViolations(plan: Plan, ctx: PlanValidationContext): PlanViolation[] {
  const violations: PlanViolation[] = [];
  const ids = plan.steps.map((step) => step.id);
  const idSet = new Set(ids);
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      duplicates.add(id);
    }
    seen.add(id);
  }
  for (const id of duplicates) {
    violations.push(violation('duplicate_step_id', `duplicate step id ${id}`, id));
  }

  for (const step of plan.steps) {
    for (const dependency of step.dependsOn) {
      if (!idSet.has(dependency)) {
        violations.push(
          violation(
            'unknown_dependency',
            `step ${step.id} depends on missing step ${dependency}`,
            step.id,
          ),
        );
      }
    }
  }

  const adjacency = new Map<string, string[]>();
  for (const step of plan.steps) {
    adjacency.set(step.id, [...step.dependsOn]);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  let cyclePath: string[] | null = null;

  function visit(node: string, stack: string[]): void {
    if (cyclePath !== null) {
      return;
    }
    if (visiting.has(node)) {
      const start = stack.indexOf(node);
      cyclePath = start === -1 ? [node] : stack.slice(start).concat(node);
      return;
    }
    if (visited.has(node)) {
      return;
    }
    visiting.add(node);
    visitStack(node, [...stack, node]);
    visiting.delete(node);
    visited.add(node);
  }

  function visitStack(node: string, stack: string[]): void {
    for (const next of adjacency.get(node) ?? []) {
      visit(next, stack);
    }
  }

  for (const step of plan.steps) {
    visit(step.id, []);
    if (cyclePath !== null) {
      break;
    }
  }

  if (cyclePath !== null) {
    violations.push(
      violation('cycle', 'step dependency graph contains a cycle', undefined, cyclePath),
    );
  }

  for (const gateId of ctx.mandatoryGates) {
    if (!idSet.has(gateId)) {
      violations.push(violation('gate_removed', `mandatory gate ${gateId} was removed`));
    }
  }

  return violations;
}

function computeLayers(steps: readonly PlanStep[]): Map<string, number> {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const memo = new Map<string, number>();

  function layerFor(id: string, trail: Set<string>): number {
    const cached = memo.get(id);
    if (cached !== undefined) {
      return cached;
    }
    if (trail.has(id)) {
      return 0;
    }
    const step = byId.get(id);
    if (step === undefined) {
      return 0;
    }
    const nextTrail = new Set(trail);
    nextTrail.add(id);
    let layer = 0;
    for (const dependency of step.dependsOn) {
      layer = Math.max(layer, layerFor(dependency, nextTrail) + 1);
    }
    memo.set(id, layer);
    return layer;
  }

  for (const step of steps) {
    layerFor(step.id, new Set());
  }
  return memo;
}

function collectBudgetViolations(plan: Plan, ctx: PlanValidationContext): PlanViolation[] {
  const violations: PlanViolation[] = [];
  let totalMinutes = 0;
  for (const step of plan.steps) {
    if (step.budget !== undefined) {
      totalMinutes += step.budget.minutes;
    }
    if (step.modelClass !== undefined && !MODEL_CLASS_SET.has(step.modelClass)) {
      violations.push(
        violation(
          'invalid_model_class',
          `step ${step.id} uses invalid model class ${step.modelClass}`,
          step.id,
        ),
      );
    }
    if (step.mode !== undefined && !STEP_MODE_SET.has(step.mode)) {
      violations.push(
        violation('invalid_step_mode', `step ${step.id} uses invalid mode ${step.mode}`, step.id),
      );
    }
  }
  if (totalMinutes > ctx.budgetLimitMinutes) {
    violations.push(
      violation(
        'over_budget',
        `plan budget ${totalMinutes} minutes exceeds limit ${ctx.budgetLimitMinutes}`,
      ),
    );
  }

  const layers = computeLayers(plan.steps);
  const counts = new Map<number, number>();
  for (const layer of layers.values()) {
    counts.set(layer, (counts.get(layer) ?? 0) + 1);
  }
  for (const [layer, count] of counts) {
    if (count > ctx.maxConcurrent) {
      violations.push(
        violation(
          'concurrency_exceeded',
          `dependency layer ${layer} runs ${count} steps but max concurrent is ${ctx.maxConcurrent}`,
        ),
      );
    }
  }
  return violations;
}

function edgeKey(edge: PlanPrEdge): string {
  return `${edge.from}\t${edge.to}\t${edge.kind}`;
}

function mergedPrGraphHasCycle(edges: readonly PlanPrEdge[]): boolean {
  const nodes = new Set<string>();
  for (const edge of edges) {
    nodes.add(edge.from);
    nodes.add(edge.to);
  }
  const incoming = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) {
    incoming.set(node, 0);
    adjacency.set(node, []);
  }
  for (const edge of edges) {
    adjacency.get(edge.to)?.push(edge.from);
    incoming.set(edge.from, (incoming.get(edge.from) ?? 0) + 1);
  }

  const queue = [...nodes].filter((key) => (incoming.get(key) ?? 0) === 0);
  let processed = 0;
  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) {
      break;
    }
    processed += 1;
    for (const child of adjacency.get(next) ?? []) {
      const count = (incoming.get(child) ?? 0) - 1;
      incoming.set(child, count);
      if (count === 0) {
        queue.push(child);
      }
    }
  }
  return processed !== nodes.size;
}

function collectPrEdgeViolations(plan: Plan, ctx: PlanValidationContext): PlanViolation[] {
  const violations: PlanViolation[] = [];
  const existing = new Set(ctx.prGraphEdges.map((edge) => edgeKey(edge)));

  // A reversal only matches an existing edge of the same kind; a reversal of a different kind is
  // still rejected by the merged-graph cycle check below, which ignores edge kinds.
  for (const edge of plan.prEdges) {
    const reverse: PlanPrEdge = { from: edge.to, to: edge.from, kind: edge.kind };
    if (existing.has(edgeKey(reverse))) {
      violations.push(
        violation(
          'pr_edge_conflict',
          `plan edge ${edge.from}->${edge.to} reverses an existing pull request dependency`,
        ),
      );
    }
  }

  if (plan.prEdges.length > 0) {
    const merged = [...ctx.prGraphEdges, ...plan.prEdges];
    if (mergedPrGraphHasCycle(merged)) {
      violations.push(
        violation(
          'pr_edge_conflict',
          'plan pull request edges would create a cycle in the existing graph',
        ),
      );
    }
  }
  return violations;
}

function collectIntakeViolations(plan: Plan, ctx: PlanValidationContext): PlanViolation[] {
  const violations: PlanViolation[] = [];
  if (plan.intake.dossierHash !== ctx.confirmedDossierHash) {
    violations.push(
      violation(
        'dossier_hash_mismatch',
        'plan dossier hash does not match the confirmed dossier hash',
      ),
    );
  }
  if (!ctx.dossierConfirmed) {
    violations.push(violation('dossier_not_confirmed', 'dossier is not confirmed'));
  }
  if (ctx.isDossierStale) {
    violations.push(violation('dossier_stale', 'confirmed dossier is stale'));
  }
  if (ctx.openBlockingQuestions > 0 || plan.intake.openBlockingQuestions > 0) {
    violations.push(
      violation('blocking_question_open', 'blocking intake questions are still open'),
    );
  }
  return violations;
}

/** Validates a plan and returns every violation sorted by rule then step id. */
export function validatePlan(plan: Plan, ctx: PlanValidationContext): PlanValidationReport {
  const planHash = computePlanHash(plan);
  const violations = sortViolations([
    ...collectIntakeViolations(plan, ctx),
    ...collectAgentViolations(plan, ctx),
    ...collectGraphViolations(plan, ctx),
    ...collectBudgetViolations(plan, ctx),
    ...collectPrEdgeViolations(plan, ctx),
  ]);
  return Object.freeze({
    isValid: violations.length === 0,
    planHash,
    violations,
  });
}

export type { PlanValidationReport, PlanViolation, PlanViolationCode };
