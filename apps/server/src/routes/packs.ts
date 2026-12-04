// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { PolicyService } from '@ambrosio/app-packs';
import { PACKS_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from './route-kit.js';

const listPacksRoute = tableRoute(PACKS_ROUTES, 'GET', '/packs');
const importPackRoute = tableRoute(PACKS_ROUTES, 'POST', '/packs/import');
const trustPackRoute = tableRoute(PACKS_ROUTES, 'POST', '/packs/{id}/trust');
const lintPacksRoute = tableRoute(PACKS_ROUTES, 'GET', '/packs/lint');
const bundleRoute = tableRoute(PACKS_ROUTES, 'GET', '/policies/bundles/{key}');

/**
 * Pack installation and trust. Locked-key overrides are refused by the service and its error
 * code reaches the client unchanged.
 */
export interface PackInstallPort {
  list: RouteCall<typeof listPacksRoute>;
  install: RouteCall<typeof importPackRoute>;
  trust: RouteCall<typeof trustPackRoute>;
  /** Reports problems only; nothing is installed. */
  lint: RouteCall<typeof lintPacksRoute>;
}

export type PacksRouteDeps = {
  readonly packs: PackInstallPort;
  readonly policies: Pick<PolicyService, 'getBundle'>;
};

/** Registers pack and policy bundle routes. */
export function registerPacksRoutes(scope: FastifyInstance, deps: PacksRouteDeps): void {
  registerCallRoute(scope, listPacksRoute, (ctx, input) => deps.packs.list(ctx, input));
  registerCallRoute(scope, importPackRoute, (ctx, input) => deps.packs.install(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, trustPackRoute, (ctx, input) => deps.packs.trust(ctx, input));
  registerCallRoute(scope, lintPacksRoute, (ctx, input) => deps.packs.lint(ctx, input));
  registerTableRoute(scope, bundleRoute, (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    return deps.policies.getBundle(ctx.value, request.params.key);
  });
}
