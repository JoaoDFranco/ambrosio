// SPDX-License-Identifier: Apache-2.0
// Deterministic capability to model-role routing, frontier launch rules and cross-family critics.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { ModelFamilyRef, ModelRole, ReasoningTier } from '@ambrosio/schemas';

export const TASK_CAPABILITIES = [
  'long_context_graph_spec',
  'multi_doc_drift',
  'repo_bootstrap',
  'root_cause_analysis',
  'cwe_security_audit',
  'skill_intent_audit',
  'batch_dream_synthesis',
  'pattern_mining',
  'formal_schema_proof',
  'repo_coding_refactor',
  'test_generation',
  'fixer_round',
  'ui_browser_artifact',
  'interactive_hover_debate',
  'rubber_duck',
] as const;
export type TaskCapability = (typeof TASK_CAPABILITIES)[number];

export const DEFAULT_CAPABILITY_ROUTES: Readonly<
  Record<TaskCapability, 'carbon_max' | 'opus_max'>
> = Object.freeze({
  long_context_graph_spec: 'carbon_max',
  multi_doc_drift: 'carbon_max',
  repo_bootstrap: 'carbon_max',
  root_cause_analysis: 'carbon_max',
  cwe_security_audit: 'carbon_max',
  skill_intent_audit: 'carbon_max',
  batch_dream_synthesis: 'carbon_max',
  pattern_mining: 'carbon_max',
  formal_schema_proof: 'carbon_max',
  repo_coding_refactor: 'opus_max',
  test_generation: 'opus_max',
  fixer_round: 'opus_max',
  ui_browser_artifact: 'opus_max',
  interactive_hover_debate: 'opus_max',
  rubber_duck: 'opus_max',
});

export const SINGLE_FAMILY_FALLBACK_BANNER = '[SINGLE-FAMILY FALLBACK]';
export const LOCAL_ONLY_BANNER = '[LOCAL-ONLY ROUTE]';
export const FRONTIER_FALLBACK_BANNER = '[FRONTIER FALLBACK]';

/** Smallest local open-weight model accepted as a critic for a frontier author. */
export const MIN_LOCAL_CRITIC_PARAMETER_BILLIONS = 27;

export interface AvailableModel {
  readonly role: ModelRole;
  readonly family: ModelFamilyRef;
  readonly verified: boolean;
}

export interface RouterContext {
  readonly routingPolicy: 'benchmark_max' | 'custom';
  readonly customRoutes?: Readonly<Partial<Record<TaskCapability, ModelRole>>>;
  readonly available: readonly AvailableModel[];
  readonly airgapped: boolean;
  readonly externalSidecar: boolean;
}

export interface RouteOutcome {
  readonly role: ModelRole;
  readonly family: ModelFamilyRef;
  readonly reasoningTier: ReasoningTier;
  readonly tier: 'L1' | 'L2' | 'L3';
  readonly banners: readonly string[];
}

type FrontierRole = 'carbon_max' | 'opus_max';

function isFrontierRole(role: ModelRole): role is FrontierRole {
  return role === 'carbon_max' || role === 'opus_max';
}

function tierOf(role: ModelRole): 'L1' | 'L2' | 'L3' {
  switch (role) {
    case 'carbon_max':
    case 'opus_max':
      return 'L3';
    case 'local_l2':
      return 'L2';
    case 'local_l1':
      return 'L1';
  }
}

function compareModels(a: AvailableModel, b: AvailableModel): number {
  if (a.family.familyId !== b.family.familyId) {
    return a.family.familyId < b.family.familyId ? -1 : 1;
  }
  if (a.role === b.role) return 0;
  return a.role < b.role ? -1 : 1;
}

function pick(available: readonly AvailableModel[], role: ModelRole): AvailableModel | undefined {
  const matches = available
    .filter((model) => model.role === role && (isFrontierRole(role) || model.verified))
    .sort(compareModels);
  return matches[0];
}

function outcomeFor(
  model: AvailableModel,
  requested: ReasoningTier | undefined,
  banners: readonly string[],
): RouteOutcome {
  const frontier = isFrontierRole(model.role);
  return {
    role: model.role,
    family: model.family,
    reasoningTier: frontier ? 'max' : (requested ?? 'high'),
    tier: tierOf(model.role),
    banners,
  };
}

function routeLocal(
  available: readonly AvailableModel[],
  requested: ReasoningTier | undefined,
): Result<RouteOutcome> {
  const l2 = pick(available, 'local_l2');
  if (l2 !== undefined) return ok(outcomeFor(l2, requested, [LOCAL_ONLY_BANNER]));
  const l1 = pick(available, 'local_l1');
  if (l1 !== undefined) return ok(outcomeFor(l1, requested, [LOCAL_ONLY_BANNER]));
  return err(
    appError('unavailable', 'No verified local model is available for this work.', {
      reason: 'no_local_model',
    }),
  );
}

/** Routes a capability to a model role; frontier launches always run at maximum reasoning. */
export function routeFrontierTask(
  capability: TaskCapability,
  ctx: RouterContext,
  requested?: { reasoningTier?: ReasoningTier },
): Result<RouteOutcome> {
  const requestedTier = requested?.reasoningTier;
  if (ctx.airgapped || ctx.externalSidecar) {
    return routeLocal(ctx.available, requestedTier);
  }

  const custom = ctx.routingPolicy === 'custom';
  const customRole = custom ? ctx.customRoutes?.[capability] : undefined;
  const role: ModelRole = customRole ?? DEFAULT_CAPABILITY_ROUTES[capability];

  if (!isFrontierRole(role)) {
    const model = pick(ctx.available, role);
    if (model === undefined) {
      return err(
        appError('unavailable', 'The routed local model is not available.', {
          reason: 'no_local_model',
          role,
        }),
      );
    }
    return ok(outcomeFor(model, requestedTier, []));
  }

  if (!custom && requestedTier !== undefined && requestedTier !== 'max') {
    return err(
      appError('validation_failed', 'Frontier launches must use maximum reasoning.', {
        reason: 'sub_max_frontier',
        requested: requestedTier,
      }),
    );
  }

  const primary = pick(ctx.available, role);
  if (primary !== undefined) return ok(outcomeFor(primary, 'max', []));

  const otherRole: FrontierRole = role === 'carbon_max' ? 'opus_max' : 'carbon_max';
  const other = pick(ctx.available, otherRole);
  if (other !== undefined) return ok(outcomeFor(other, 'max', [FRONTIER_FALLBACK_BANNER]));

  const local = pick(ctx.available, 'local_l2');
  if (local !== undefined) {
    return ok(outcomeFor(local, requestedTier, [FRONTIER_FALLBACK_BANNER]));
  }
  return err(
    appError('unavailable', 'No model is available for this capability.', {
      reason: 'no_model_available',
      capability,
    }),
  );
}

/** Picks a critic from a different model family than the author whenever one exists. */
export function selectCrossFamilyCritic(
  author: ModelFamilyRef,
  ctx: RouterContext,
): Result<RouteOutcome> {
  const localOnlyMode = ctx.airgapped || ctx.externalSidecar;
  const eligible = ctx.available
    .filter((model) =>
      isFrontierRole(model.role)
        ? !localOnlyMode && model.family.kind === 'frontier_cloud'
        : model.verified && model.family.kind === 'open_weight',
    )
    .sort(compareModels);

  const different = eligible.filter((model) => model.family.familyId !== author.familyId);

  const frontier = different.find((model) => isFrontierRole(model.role));
  if (frontier !== undefined) return ok(outcomeFor(frontier, 'max', []));

  const localDifferent = different.filter((model) => !isFrontierRole(model.role));
  const large = localDifferent.find(
    (model) => (model.family.parameterBillions ?? 0) >= MIN_LOCAL_CRITIC_PARAMETER_BILLIONS,
  );
  if (large !== undefined) return ok(outcomeFor(large, 'high', []));

  const anyFrontierInstalled = eligible.some((model) => isFrontierRole(model.role));
  const localOnlyChoice = anyFrontierInstalled ? undefined : localDifferent[0];
  if (localOnlyChoice !== undefined) {
    return ok(outcomeFor(localOnlyChoice, 'high', [LOCAL_ONLY_BANNER]));
  }

  const families = new Set(eligible.map((model) => model.family.familyId));
  const sameFamily = eligible.filter((model) => model.family.familyId === author.familyId);
  if (sameFamily.length > 0 && families.size === 1) {
    const model = sameFamily[0];
    if (model !== undefined) {
      return ok(
        outcomeFor(model, isFrontierRole(model.role) ? 'max' : 'high', [
          SINGLE_FAMILY_FALLBACK_BANNER,
        ]),
      );
    }
  }
  if (sameFamily.length > 0 || families.size > 0) {
    return err(
      appError('invariant_violated', 'No critic from a different model family qualifies.', {
        reason: 'same_family_critic',
        authorFamily: author.familyId,
      }),
    );
  }
  return err(
    appError('unavailable', 'No critic model is available.', { reason: 'no_critic_model' }),
  );
}
