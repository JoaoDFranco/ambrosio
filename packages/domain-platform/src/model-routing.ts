// SPDX-License-Identifier: Apache-2.0
// Model profile routing: the interactive lane runs on Cursor; background jobs follow the cost cascade.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import type { HarnessKind, ModelClass, ModelProfiles, ThinkingLevel } from '@ambrosio/schemas';

import { parseClassificationOrRestricted } from './classification';

export type Lane = 'interactive' | 'background';

export type RouteRequest = {
  readonly lane: Lane;
  readonly jobType: string;
  readonly modelClass?: ModelClass;
  readonly classification: unknown;
  readonly containsCode: boolean;
};

export type RoutingToggles = {
  /** Collapsed from toggle modes: true when models.local is on or locked_on. */
  readonly modelsLocal: boolean;
  /** Collapsed from toggle modes: true when models.api is on or locked_on. */
  readonly modelsApi: boolean;
  /** Harnesses permitted by the harness.allowed setting; Cursor routes need cursor in the list. */
  readonly allowedHarnesses: readonly HarnessKind[];
  readonly brainEmbeddingsEnabled: boolean;
  readonly retrievalRerank: boolean;
};

export type CursorModelMapping = {
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
};

export type PackModelClassMapping = Readonly<Partial<Record<ModelClass, CursorModelMapping>>>;

export type ProfileEvalResult = {
  readonly passed: boolean;
};

export type RoutingContext = {
  readonly profiles: ModelProfiles;
  readonly modelClassMapping: PackModelClassMapping;
  readonly toggles: RoutingToggles;
  readonly evalResults: Readonly<Record<string, ProfileEvalResult>>;
  readonly cursorAvailable: boolean;
  readonly apiApproved: boolean;
};

export type RouteProvider = 'cursor' | 'local' | 'api' | 'decision';

export type RouteRefusalReason = 'toggle_off' | 'not_approved' | 'data_policy';

export type RouteRefusal = {
  readonly provider: RouteProvider;
  readonly reason: RouteRefusalReason;
};

export type RouteDecision = {
  readonly provider: RouteProvider;
  readonly model?: string;
  readonly modelClass?: ModelClass;
  readonly thinkingLevel?: ThinkingLevel;
  readonly fallbackFrom?: boolean;
  readonly refusals?: readonly RouteRefusal[];
};

export const COST_CASCADE = ['filter', 'decision', 'local', 'cursor'] as const;
export type CostCascadeStep = (typeof COST_CASCADE)[number];

const JOB_CASCADE_STEPS: Readonly<Record<string, readonly CostCascadeStep[]>> = {
  decision: ['filter', 'decision', 'local', 'cursor'],
  extraction: ['local', 'cursor'],
  summary: ['local', 'cursor'],
  judge: ['cursor'],
  embedding: ['local'],
  reranking: ['local'],
};

type CascadeCandidate = {
  readonly id: string;
  readonly provider: RouteProvider;
  readonly model?: string;
  readonly modelClass?: ModelClass;
};

function classificationForbidden(classification: unknown, neverSend: readonly string[]): boolean {
  const parsed = parseClassificationOrRestricted(classification);
  if (parsed === 'restricted') {
    return true;
  }
  if (typeof classification === 'string' && neverSend.includes(classification)) {
    return true;
  }
  return neverSend.includes(parsed);
}

function cascadeStepsForJob(jobType: string): readonly CostCascadeStep[] {
  return JOB_CASCADE_STEPS[jobType] ?? ['local', 'cursor'];
}

function candidateIdForJobProvider(jobType: string, provider: 'local' | 'api'): string {
  return `${jobType}:${provider}`;
}

function candidatesForJob(jobType: string, profiles: ModelProfiles): readonly CascadeCandidate[] {
  const job = profiles.jobs[jobType];
  if (job === undefined) {
    return [];
  }
  const steps = cascadeStepsForJob(jobType);
  const decisionJob = profiles.jobs['decision'];
  const list: CascadeCandidate[] = [];
  for (const step of steps) {
    switch (step) {
      case 'filter':
        list.push({
          id: `${jobType}:filter`,
          provider: 'local',
          model: 'deterministic-filter',
        });
        break;
      case 'decision':
        if (decisionJob?.provider !== 'api' || decisionJob.model === undefined) {
          break;
        }
        list.push({
          id: `${jobType}:decision`,
          provider: 'decision',
          model: decisionJob.model,
        });
        break;
      case 'local': {
        const localOnlyJob = jobType === 'embedding' || jobType === 'reranking';
        if (localOnlyJob && job.provider !== 'local') {
          break;
        }
        switch (job.provider) {
          case 'local':
            list.push({
              id: candidateIdForJobProvider(jobType, 'local'),
              provider: 'local',
              model: job.model,
            });
            break;
          case 'api':
            list.push({
              id: candidateIdForJobProvider(jobType, 'api'),
              provider: 'api',
              model: job.model,
            });
            break;
          case 'cursor':
            break;
          default:
            assertNever(job.provider);
        }
        break;
      }
      case 'cursor':
        list.push({
          id: `${jobType}:cursor`,
          provider: 'cursor',
          modelClass: job.modelClass,
        });
        break;
      default:
        assertNever(step);
    }
  }
  return list;
}

function gateProvider(provider: RouteProvider, ctx: RoutingContext): Result<void, RouteRefusal> {
  switch (provider) {
    case 'local':
      if (!ctx.toggles.modelsLocal) {
        return err({ provider, reason: 'toggle_off' });
      }
      return ok(undefined);
    case 'api':
    case 'decision': {
      // Default chosen: hosted typed-decision models follow the same toggle path as paid API providers.
      if (!ctx.toggles.modelsApi) {
        return err({ provider, reason: 'toggle_off' });
      }
      const api = ctx.profiles.providers.api;
      if (api?.enabled !== true) {
        return err({ provider, reason: 'toggle_off' });
      }
      if (api.approvedProviderRequired && !ctx.apiApproved) {
        return err({ provider, reason: 'not_approved' });
      }
      return ok(undefined);
    }
    case 'cursor':
      return ok(undefined);
    default:
      assertNever(provider);
  }
}

function dataPolicyRefusal(
  provider: RouteProvider,
  request: RouteRequest,
  profiles: ModelProfiles,
): RouteRefusal | null {
  if (provider === 'cursor') {
    return null;
  }
  const parsed = parseClassificationOrRestricted(request.classification);
  const allowed = profiles.dataPolicy.allowedClassifications;
  if (!allowed.includes(parsed as (typeof allowed)[number])) {
    return { provider, reason: 'data_policy' };
  }
  if (request.containsCode && !profiles.dataPolicy.allowCode) {
    return { provider, reason: 'data_policy' };
  }
  return null;
}

function refusalErrorCode(
  reason: RouteRefusalReason,
): 'toggle_off' | 'approval_required' | 'forbidden' {
  switch (reason) {
    case 'toggle_off':
      return 'toggle_off';
    case 'not_approved':
      return 'approval_required';
    case 'data_policy':
      return 'forbidden';
    default:
      assertNever(reason);
  }
}

function localOnlyRouteFailure(refusals: readonly RouteRefusal[]): Result<RouteDecision> {
  const first = refusals[0];
  if (first === undefined) {
    return err(
      appError('unavailable', 'No permitted local profile for this job type', { refusals }),
    );
  }
  return err(
    appError(refusalErrorCode(first.reason), 'Local provider is unavailable for this job type', {
      refusals,
    }),
  );
}

function jobToggleGate(jobType: string, ctx: RoutingContext): Result<void> {
  const job = ctx.profiles.jobs[jobType];
  if (job?.enabled === false) {
    return err(appError('toggle_off', 'Job profile is disabled'));
  }
  if (jobType === 'embedding') {
    if (!ctx.toggles.brainEmbeddingsEnabled) {
      return err(
        appError('toggle_off', 'Embedding retrieval is disabled', {
          toggle: 'brain.embeddings.enabled',
        }),
      );
    }
    if (!ctx.toggles.modelsLocal) {
      return err(appError('toggle_off', 'Local models are disabled', { toggle: 'models.local' }));
    }
    return ok(undefined);
  }
  if (jobType === 'reranking') {
    if (!ctx.toggles.retrievalRerank) {
      return err(appError('toggle_off', 'Reranking is disabled', { toggle: 'retrieval.rerank' }));
    }
    if (!ctx.toggles.modelsLocal) {
      return err(appError('toggle_off', 'Local models are disabled', { toggle: 'models.local' }));
    }
    return ok(undefined);
  }
  return ok(undefined);
}

function recordRefusal(refusals: RouteRefusal[], refusal: RouteRefusal): void {
  if (
    refusals.some(
      (existing) => existing.provider === refusal.provider && existing.reason === refusal.reason,
    )
  ) {
    return;
  }
  refusals.push(refusal);
}

function routeInteractive(request: RouteRequest, ctx: RoutingContext): Result<RouteDecision> {
  if (classificationForbidden(request.classification, ctx.profiles.dataPolicy.neverSend)) {
    return err(appError('forbidden', 'Content classification cannot be sent to a model provider'));
  }
  if (!ctx.toggles.allowedHarnesses.includes('cursor')) {
    return err(appError('forbidden', 'The Cursor harness is not permitted by harness.allowed'));
  }
  if (!ctx.cursorAvailable) {
    return err(appError('unavailable', 'Cursor is unavailable'));
  }
  if (request.modelClass === undefined) {
    return err(appError('not_found', 'Model class is required for interactive routing'));
  }
  const mapping = ctx.modelClassMapping[request.modelClass];
  if (mapping === undefined) {
    return err(appError('not_found', 'Model class is not mapped to a Cursor model'));
  }
  return ok({
    provider: 'cursor',
    model: mapping.model,
    thinkingLevel: mapping.thinkingLevel,
    modelClass: request.modelClass,
  });
}

function routeBackground(request: RouteRequest, ctx: RoutingContext): Result<RouteDecision> {
  if (classificationForbidden(request.classification, ctx.profiles.dataPolicy.neverSend)) {
    return err(appError('forbidden', 'Content classification cannot be sent to a model provider'));
  }
  const toggleGate = jobToggleGate(request.jobType, ctx);
  if (!toggleGate.ok) {
    return toggleGate;
  }
  const job = ctx.profiles.jobs[request.jobType];
  if (job === undefined) {
    return err(appError('not_found', 'Unknown job type'));
  }
  const localOnly = request.jobType === 'embedding' || request.jobType === 'reranking';
  const refusals: RouteRefusal[] = [];
  const candidates = candidatesForJob(request.jobType, ctx.profiles);
  let deferredToCursorFallback = false;

  for (const candidate of candidates) {
    if (candidate.provider === 'cursor') {
      continue;
    }
    const gate = gateProvider(candidate.provider, ctx);
    if (!gate.ok) {
      recordRefusal(refusals, gate.error);
      deferredToCursorFallback = true;
      continue;
    }
    const policy = dataPolicyRefusal(candidate.provider, request, ctx.profiles);
    if (policy !== null) {
      recordRefusal(refusals, policy);
      deferredToCursorFallback = true;
      continue;
    }
    const evalResult = ctx.evalResults[candidate.id];
    if (evalResult?.passed !== true) {
      deferredToCursorFallback = true;
      continue;
    }
    return ok({
      provider: candidate.provider,
      model: candidate.model,
      modelClass: candidate.modelClass,
      refusals,
    });
  }

  if (localOnly) {
    return localOnlyRouteFailure(refusals);
  }

  const fallback = job.fallback ?? 'cursor';
  if (fallback !== 'cursor') {
    return err(appError('unavailable', 'No permitted profile and no Cursor fallback'));
  }
  if (!ctx.toggles.allowedHarnesses.includes('cursor')) {
    return err(appError('forbidden', 'The Cursor harness is not permitted by harness.allowed'));
  }
  if (!ctx.cursorAvailable) {
    return err(appError('unavailable', 'Cursor is unavailable'));
  }
  return ok({
    provider: 'cursor',
    modelClass: job.modelClass,
    ...(deferredToCursorFallback ? { fallbackFrom: true as const, refusals } : { refusals }),
  });
}

/** Chooses the provider for a model call from profiles, toggles and evaluation results. */
export function routeModelCall(request: RouteRequest, ctx: RoutingContext): Result<RouteDecision> {
  switch (request.lane) {
    case 'interactive':
      return routeInteractive(request, ctx);
    case 'background':
      return routeBackground(request, ctx);
    default:
      assertNever(request.lane);
  }
}
