// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { ADMISSION_ROUTES } from '@ambrosio/schemas';

import { registerCallRoute, tableRoute, type RouteCall } from '../route-kit.js';

const listDecisionsRoute = tableRoute(ADMISSION_ROUTES, 'GET', '/admission/decisions');
const getDecisionRoute = tableRoute(ADMISSION_ROUTES, 'GET', '/admission/decisions/{id}');
const listOutboxRoute = tableRoute(ADMISSION_ROUTES, 'GET', '/team-outbox');
const withdrawRoute = tableRoute(ADMISSION_ROUTES, 'POST', '/team-outbox/{id}/withdraw');

/**
 * Admission audit rows with their scores and blocking stage. Reading is the only access: no
 * route admits content, because admission runs when an episode closes.
 */
export interface AdmissionAuditPort {
  list: RouteCall<typeof listDecisionsRoute>;
  get: RouteCall<typeof getDecisionRoute>;
}

/** Items waiting to reach a team brain; the owner can withdraw one before it is promoted. */
export interface TeamOutboxPort {
  list: RouteCall<typeof listOutboxRoute>;
  withdraw: RouteCall<typeof withdrawRoute>;
}

export type AdmissionAndOutboxRouteDeps = {
  readonly admission: AdmissionAuditPort;
  readonly outbox: TeamOutboxPort;
};

/** Registers admission audit and team outbox routes. */
export function registerAdmissionAndOutboxRoutes(
  scope: FastifyInstance,
  deps: AdmissionAndOutboxRouteDeps,
): void {
  const { admission, outbox } = deps;
  registerCallRoute(scope, listDecisionsRoute, (ctx, input) => admission.list(ctx, input));
  registerCallRoute(scope, getDecisionRoute, (ctx, input) => admission.get(ctx, input));
  registerCallRoute(scope, listOutboxRoute, (ctx, input) => outbox.list(ctx, input));
  registerCallRoute(scope, withdrawRoute, (ctx, input) => outbox.withdraw(ctx, input));
}
