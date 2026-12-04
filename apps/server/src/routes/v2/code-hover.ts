// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { HOVER_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const hoverRoute = tableRoute(HOVER_ROUTES, 'POST', '/code/hover-explain');
const followUpRoute = tableRoute(HOVER_ROUTES, 'POST', '/code/hover-explain/follow-up');
const lockRoute = tableRoute(HOVER_ROUTES, 'POST', '/code/hover-explain/lock-preference');

/**
 * Answers a hover from the syntax-tree index or the card cache. It never calls a model; an
 * unknown range answers `not_found`.
 */
export interface HoverExplainPort {
  explain: RouteCall<typeof hoverRoute>;
}

/** The only hover path that calls a model; an air-gapped workspace answers from a local model. */
export interface HoverFollowUpPort {
  ask: RouteCall<typeof followUpRoute>;
}

/** Stages a personal preference proposal bound to a base revision and payload hash. */
export interface HoverPreferencePort {
  lock: RouteCall<typeof lockRoute>;
}

export type CodeHoverRouteDeps = {
  readonly hover: HoverExplainPort;
  readonly followUp: HoverFollowUpPort;
  readonly preferences: HoverPreferencePort;
  /** Monotonic milliseconds used for the `Server-Timing` header. */
  readonly nowMs: () => number;
};

/** Registers the hover explainer, its follow-up question and the preference lock routes. */
export function registerCodeHoverRoutes(scope: FastifyInstance, deps: CodeHoverRouteDeps): void {
  const { hover, followUp, preferences, nowMs } = deps;

  registerTableRoute(scope, hoverRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const startedAt = nowMs();
    const explained = await hover.explain(ctx.value, {
      params: undefined,
      query: undefined,
      body: request.body,
    });
    void reply.header('server-timing', `index;dur=${Math.max(0, nowMs() - startedAt).toFixed(1)}`);
    return explained;
  });

  registerCallRoute(scope, followUpRoute, (ctx, input) => followUp.ask(ctx, input));
  registerCallRoute(scope, lockRoute, (ctx, input) => preferences.lock(ctx, input), {
    created: true,
  });
}
