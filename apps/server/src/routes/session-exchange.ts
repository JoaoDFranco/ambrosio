// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { appError } from '@ambrosio/kernel';
import { ExchangeTokenResponse, toFastifyPath } from '@ambrosio/schemas';

import { sendProblem } from '../http/problem.js';
import { requestState } from '../http/request-scope.js';
import type { SessionManager } from '../http/security.js';

export type SessionExchangeRouteOptions = {
  readonly sessionManager: SessionManager;
};

/**
 * Registers `POST /session/exchange-token`: a bearer-authenticated call that mints a single-use
 * browser exchange token for the workspace named by the route. A cookie session cannot mint
 * further tokens, and no token is stored beyond the session manager's in-memory set.
 */
export function registerSessionExchangeRoute(
  scope: FastifyInstance,
  options: SessionExchangeRouteOptions,
): void {
  scope.route({
    method: 'POST',
    url: toFastifyPath('/session/exchange-token'),
    schema: { response: { 200: ExchangeTokenResponse } },
    handler: (request, reply) => {
      const state = requestState(request);
      const requestId = state.requestId;
      const slug = state.scope?.workspaceSlug;
      if (
        slug === undefined ||
        state.authKind !== 'bearer' ||
        state.scope?.credential.scope !== 'owner'
      ) {
        sendProblem(
          reply,
          appError('forbidden', 'A bearer token is required to mint an exchange token'),
          requestId,
          401,
        );
        return reply;
      }
      const minted = options.sessionManager.mintExchangeToken(slug);
      return reply.send({
        exchangeToken: minted.token,
        expiresAt: minted.expiresAt.toISOString(),
      });
    },
  });
}
