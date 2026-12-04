// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { WorkspacePoolHandle } from '@ambrosio/app-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { EVAL_ROUTES, type ApiRoute } from '@ambrosio/schemas';

import { requestState } from '../../http/request-scope.js';
import {
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type TypedRequest,
} from '../route-kit.js';

const listGoldenRoute = tableRoute(EVAL_ROUTES, 'GET', '/eval/golden');
const createGoldenRoute = tableRoute(EVAL_ROUTES, 'POST', '/eval/golden');
const confirmGoldenRoute = tableRoute(EVAL_ROUTES, 'POST', '/eval/golden/{id}/confirm');
const baselineRoute = tableRoute(EVAL_ROUTES, 'POST', '/eval/baseline');
const startRunRoute = tableRoute(EVAL_ROUTES, 'POST', '/eval/runs');
const getRunRoute = tableRoute(EVAL_ROUTES, 'GET', '/eval/runs/{id}');
const judgeQueueRoute = tableRoute(EVAL_ROUTES, 'GET', '/judges/queue');
const judgeLabelRoute = tableRoute(EVAL_ROUTES, 'POST', '/judges/labels');
const measurementsRoute = tableRoute(EVAL_ROUTES, 'GET', '/judges/measurements');
const calibrationRoute = tableRoute(EVAL_ROUTES, 'GET', '/calibration');
const readoutRoute = tableRoute(EVAL_ROUTES, 'POST', '/eval/readout-v2');

/** Marker for the evaluation role pool passed into eval services; no other pool may substitute. */
export type EvalRolePool = { readonly kind: 'eval' };

type WorkspacePools = {
  readonly eval: EvalRolePool;
};

type WorkspaceWithPools = WorkspacePoolHandle & { readonly pools: WorkspacePools };

function evalPoolOf(workspace: WorkspacePoolHandle): Result<EvalRolePool> {
  const pools = (workspace as Partial<WorkspaceWithPools>).pools;
  if (pools?.eval === undefined) {
    return err(appError('forbidden', 'Request has no evaluation pool'));
  }
  return ok(pools.eval);
}

/** Golden question set. Held-out questions are never part of a tuning response. */
export interface GoldenSetPort {
  list: RouteCall<typeof listGoldenRoute>;
  create: RouteCall<typeof createGoldenRoute>;
  confirm: RouteCall<typeof confirmGoldenRoute>;
}

/** Baselines and runs with per-stratum metrics, explicit denominators and failure labels. */
export interface EvalRunPort {
  baseline: RouteCall<typeof baselineRoute>;
  start: RouteCall<typeof startRunRoute>;
  get: RouteCall<typeof getRunRoute>;
}

/** Blinded judge queue, owner labels and the measurements derived from them. */
export interface JudgeLabelPort {
  queue: RouteCall<typeof judgeQueueRoute>;
  label: RouteCall<typeof judgeLabelRoute>;
  measurements: RouteCall<typeof measurementsRoute>;
}

/** Brier score and reliability per judge flavour. */
export interface CalibrationPort {
  read: RouteCall<typeof calibrationRoute>;
}

/** Release readout: hypothesis verdicts, latency targets and deferred-feature triggers. */
export interface ReadoutPort {
  run: RouteCall<typeof readoutRoute>;
}

/** Services of one workspace, all built over the evaluation role pool and no other pool. */
export type EvalServices = {
  readonly golden: GoldenSetPort;
  readonly runs: EvalRunPort;
  readonly judges: JudgeLabelPort;
  readonly calibration: CalibrationPort;
  readonly readout: ReadoutPort;
};

/**
 * Builds evaluation services for one workspace. The factory receives only the evaluation role pool
 * of that workspace, never the full pool handle.
 */
export interface EvalServiceFactory {
  forEvalPool(pool: EvalRolePool, workspaceSlug: string): Result<EvalServices>;
}

/** Decides whether the acting principal is the workspace owner; collab members are not. */
export interface EvalOwnerGate {
  isOwner(ctx: UseCaseContext): boolean;
}

export type EvalRouteDeps = {
  readonly services: EvalServiceFactory;
  readonly owner: EvalOwnerGate;
};

type Guarded = { readonly ctx: UseCaseContext; readonly services: EvalServices };

function guard(request: FastifyRequest, deps: EvalRouteDeps): Result<Guarded> {
  const ctx = useCaseContextOf(request);
  if (!ctx.ok) {
    return ctx;
  }
  const state = requestState(request);
  if (state.scope?.credential.scope !== 'owner' || !deps.owner.isOwner(ctx.value)) {
    return err(appError('forbidden', 'Evaluation is available to the workspace owner only'));
  }
  if (state.workspace === undefined) {
    return err(appError('forbidden', 'Request has no workspace pools'));
  }
  const evalPool = evalPoolOf(state.workspace);
  if (!evalPool.ok) {
    return evalPool;
  }
  const services = deps.services.forEvalPool(evalPool.value, state.workspace.slug);
  if (!services.ok) {
    return services;
  }
  return ok({ ctx: ctx.value, services: services.value });
}

function registerGuarded<R extends ApiRoute>(
  scope: FastifyInstance,
  deps: EvalRouteDeps,
  route: R,
  pick: (services: EvalServices) => RouteCall<R>,
  options: { readonly created?: boolean } = {},
): void {
  registerTableRoute(scope, route, async (request: TypedRequest<R>, reply) => {
    const guarded = guard(request, deps);
    if (!guarded.ok) {
      return guarded;
    }
    const result = await pick(guarded.value.services)(guarded.value.ctx, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (result.ok && options.created === true) {
      void reply.code(201);
    }
    return result;
  });
}

/** Registers owner-only golden set, run, judge and calibration routes. */
export function registerEvalRoutes(scope: FastifyInstance, deps: EvalRouteDeps): void {
  registerTableRoute(scope, listGoldenRoute, async (request) => {
    const guarded = guard(request, deps);
    if (!guarded.ok) {
      return guarded;
    }
    const split = request.query.split ?? 'tuning';
    const listed = await guarded.value.services.golden.list(guarded.value.ctx, {
      params: request.params,
      query: { ...request.query, split },
      body: request.body,
    });
    if (!listed.ok || split === 'held-out') {
      return listed;
    }
    return ok({
      ...listed.value,
      items: listed.value.items.filter((item) => item.split !== 'held-out'),
    });
  });
  registerGuarded(scope, deps, createGoldenRoute, (s) => s.golden.create, { created: true });
  registerGuarded(scope, deps, confirmGoldenRoute, (s) => s.golden.confirm);
  registerGuarded(scope, deps, baselineRoute, (s) => s.runs.baseline, { created: true });
  registerGuarded(scope, deps, startRunRoute, (s) => s.runs.start, { created: true });
  registerGuarded(scope, deps, getRunRoute, (s) => s.runs.get);
  registerGuarded(scope, deps, judgeQueueRoute, (s) => s.judges.queue);
  registerGuarded(scope, deps, judgeLabelRoute, (s) => s.judges.label, { created: true });
  registerGuarded(scope, deps, measurementsRoute, (s) => s.judges.measurements);
  registerGuarded(scope, deps, calibrationRoute, (s) => s.calibration.read);
  registerGuarded(scope, deps, readoutRoute, (s) => s.readout.run);
}
