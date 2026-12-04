// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { TRANSFER_BOOK_ROUTES } from '@ambrosio/schemas';

import { registerCallRoute, tableRoute, type RouteCall } from '../route-kit.js';

const createRoute = tableRoute(TRANSFER_BOOK_ROUTES, 'POST', '/transfer-books');
const getRoute = tableRoute(TRANSFER_BOOK_ROUTES, 'GET', '/transfer-books/{id}');
const verifyRoute = tableRoute(TRANSFER_BOOK_ROUTES, 'POST', '/transfer-books/{id}/verify');
const injectRoute = tableRoute(TRANSFER_BOOK_ROUTES, 'POST', '/transfer-books/{id}/inject');

/**
 * Transfer books move knowledge between brains. Verification lists every paragraph that is not
 * cited with a passing quote hash. Injecting into a personal brain mounts the book and stages a
 * changeset; injecting into a team brain runs the promotion gate and needs a promotion approval.
 * The access ceiling is the intersection of the source and the target.
 */
export interface TransferBookPort {
  create: RouteCall<typeof createRoute>;
  get: RouteCall<typeof getRoute>;
  verify: RouteCall<typeof verifyRoute>;
  inject: RouteCall<typeof injectRoute>;
}

export type TransferBookRouteDeps = { readonly books: TransferBookPort };

/** Registers transfer book compile, read, verify and inject routes. */
export function registerTransferBookRoutes(
  scope: FastifyInstance,
  deps: TransferBookRouteDeps,
): void {
  const { books } = deps;
  registerCallRoute(scope, createRoute, (ctx, input) => books.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getRoute, (ctx, input) => books.get(ctx, input));
  registerCallRoute(scope, verifyRoute, (ctx, input) => books.verify(ctx, input));
  registerCallRoute(scope, injectRoute, (ctx, input) => books.inject(ctx, input));
}
