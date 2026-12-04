// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { COCKPIT_ROUTES, type DebateResponse } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const sessionRoute = tableRoute(COCKPIT_ROUTES, 'GET', '/cockpit/sessions/{id}');
const verdictRoute = tableRoute(COCKPIT_ROUTES, 'POST', '/cockpit/verdict');
const startDebateRoute = tableRoute(COCKPIT_ROUTES, 'POST', '/debate/start');
const getDebateRoute = tableRoute(COCKPIT_ROUTES, 'GET', '/debate/{id}');
const refereeRoute = tableRoute(COCKPIT_ROUTES, 'POST', '/debate/{id}/referee');

/**
 * Verification cockpit. A verdict is bound to the base revision, the payload hash and the
 * ground truth the reviewer saw; when the live code blob or schema hash moved the service
 * answers `ground_truth_changed` and writes nothing, and the route returns that unchanged.
 */
export interface VerificationCockpitPort {
  session: RouteCall<typeof sessionRoute>;
  verdict: RouteCall<typeof verdictRoute>;
}

/**
 * Debate arena. The author and the refuter come from different model families, a debate has at
 * most three rounds and each turn is capped in words by the service. Only a human referee
 * settles a critique.
 */
export interface DebateArenaPort {
  start: RouteCall<typeof startDebateRoute>;
  get: RouteCall<typeof getDebateRoute>;
  referee: RouteCall<typeof refereeRoute>;
}

export type CockpitAndDebateRouteDeps = {
  readonly cockpit: VerificationCockpitPort;
  readonly debates: DebateArenaPort;
};

function checkFamilies(debate: DebateResponse): Result<DebateResponse> {
  if (debate.authorFamily.familyId === debate.criticFamily.familyId) {
    return err(
      appError('invariant_violated', 'The refuter must come from a different model family', {
        familyId: debate.authorFamily.familyId,
      }),
    );
  }
  return ok(debate);
}

/** Registers verification cockpit and debate arena routes. */
export function registerCockpitAndDebateRoutes(
  scope: FastifyInstance,
  deps: CockpitAndDebateRouteDeps,
): void {
  const { cockpit, debates } = deps;

  registerCallRoute(scope, sessionRoute, (ctx, input) => cockpit.session(ctx, input));
  registerCallRoute(scope, verdictRoute, (ctx, input) => cockpit.verdict(ctx, input));

  registerTableRoute(scope, startDebateRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const started = await debates.start(ctx.value, {
      params: undefined,
      query: undefined,
      body: request.body,
    });
    if (!started.ok) {
      return started;
    }
    const checked = checkFamilies(started.value);
    if (checked.ok) {
      void reply.code(201);
    }
    return checked;
  });

  registerCallRoute(scope, getDebateRoute, (ctx, input) => debates.get(ctx, input));
  registerCallRoute(scope, refereeRoute, (ctx, input) => debates.referee(ctx, input));
}
