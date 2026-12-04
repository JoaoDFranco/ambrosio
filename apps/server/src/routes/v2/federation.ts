// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { FEDERATION_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type RouteInput,
} from '../route-kit.js';

const listMountsRoute = tableRoute(FEDERATION_ROUTES, 'GET', '/brain/mounts');
const createMountRoute = tableRoute(FEDERATION_ROUTES, 'POST', '/brain/mounts');
const deleteMountRoute = tableRoute(FEDERATION_ROUTES, 'DELETE', '/brain/mounts/{id}');
const syncMountRoute = tableRoute(FEDERATION_ROUTES, 'POST', '/brain/mounts/{id}/sync');
const outboxRoute = tableRoute(FEDERATION_ROUTES, 'GET', '/brain/outbox');
const promoteRoute = tableRoute(FEDERATION_ROUTES, 'POST', '/brain/promote');
const getBrainsRoute = tableRoute(FEDERATION_ROUTES, 'GET', '/projects/{slug}/brains');
const putBrainsRoute = tableRoute(FEDERATION_ROUTES, 'PUT', '/projects/{slug}/brains');

/**
 * Federated brain mounts. The signing key of a mount lives in the keychain and is never echoed.
 * Sync answers either the jittered schedule or the pull result.
 */
export interface BrainMountPort {
  list: RouteCall<typeof listMountsRoute>;
  create: RouteCall<typeof createMountRoute>;
  remove(
    ctx: UseCaseContext,
    input: RouteInput<typeof deleteMountRoute>,
  ): Promise<Result<undefined>>;
  sync: RouteCall<typeof syncMountRoute>;
}

/**
 * Promotion into a team brain. The four-stage gate runs first and a blocked item reports its
 * stage; the approval is bound to the base revision and the payload hash.
 */
export interface BrainPromotionPort {
  outbox: RouteCall<typeof outboxRoute>;
  promote: RouteCall<typeof promoteRoute>;
}

/**
 * Project brain bindings. The routing envelope is compiled by the service and never accepted
 * from the client; a read-only archive mount is not a valid write target.
 */
export interface ProjectBrainBindingPort {
  get: RouteCall<typeof getBrainsRoute>;
  put: RouteCall<typeof putBrainsRoute>;
}

export type FederationRouteDeps = {
  readonly mounts: BrainMountPort;
  readonly promotion: BrainPromotionPort;
  readonly bindings: ProjectBrainBindingPort;
};

/** Registers brain mount, sync, promotion and project binding routes. */
export function registerFederationRoutes(scope: FastifyInstance, deps: FederationRouteDeps): void {
  const { mounts, promotion, bindings } = deps;

  registerCallRoute(scope, listMountsRoute, (ctx, input) => mounts.list(ctx, input));
  registerCallRoute(scope, createMountRoute, (ctx, input) => mounts.create(ctx, input), {
    created: true,
  });
  registerTableRoute(scope, deleteMountRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const removed = await mounts.remove(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    return removed.ok ? ok(null) : removed;
  });
  registerCallRoute(scope, syncMountRoute, (ctx, input) => mounts.sync(ctx, input));
  registerCallRoute(scope, outboxRoute, (ctx, input) => promotion.outbox(ctx, input));
  registerCallRoute(scope, promoteRoute, (ctx, input) => promotion.promote(ctx, input));
  registerCallRoute(scope, getBrainsRoute, (ctx, input) => bindings.get(ctx, input));
  registerCallRoute(scope, putBrainsRoute, (ctx, input) => bindings.put(ctx, input));
}
