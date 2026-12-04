// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance } from 'fastify';

import type { HealthService } from '@ambrosio/app-platform';
import type { Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import { ExchangeTokenSchema, SESSION_ROUTES, type HealthResponse } from '@ambrosio/schemas';

import { sendProblem } from '../http/problem.js';
import { requestState } from '../http/request-scope.js';
import { SESSION_TTL_HOURS, sessionCookieName, type SessionManager } from '../http/security.js';
import { registerTableRoute, tableRoute } from './route-kit.js';

/** Re-mints the single-use browser exchange file of a workspace after a token was spent. */
export interface ExchangeFileWriter {
  writeFor(slug: string): Promise<Result<void>>;
}

export type SessionRouteDeps = {
  readonly sessionManager: SessionManager;
  readonly exchangeFile: ExchangeFileWriter;
  readonly health: Pick<HealthService, 'check'>;
  /** Schema version recorded in the database of the named workspace. */
  readonly schemaVersionOf: (slug: string) => Promise<Result<string>>;
  readonly actor: string;
};

const SCHEMA_VERSION_UNAVAILABLE = 'unavailable' as const;

function slugOfExchangeToken(token: string): string {
  const dot = token.indexOf('.');
  return dot === -1 ? '' : token.slice(0, dot);
}

/** Registers session exchange, logout and the public health report on a mounted scope. */
export function registerSessionRoutes(scope: FastifyInstance, deps: SessionRouteDeps): void {
  registerTableRoute(
    scope,
    tableRoute(SESSION_ROUTES, 'POST', '/session'),
    async (request, reply) => {
      const state = requestState(request);
      const requestId = state.requestId;
      const slug = state.routeSlug;
      if (slug === undefined) {
        return err(appError('not_found', 'No workspace is available'));
      }
      const { token } = request.body;
      if (!Value.Check(ExchangeTokenSchema, token)) {
        sendProblem(reply, appError('forbidden', 'Invalid exchange token'), requestId, 401);
        return ok(undefined);
      }
      if (slugOfExchangeToken(token) !== slug) {
        return err(appError('workspace_mismatch', 'Exchange token belongs to another workspace'));
      }
      const exchanged = deps.sessionManager.exchange(token);
      if (!exchanged.ok) {
        sendProblem(reply, appError('forbidden', 'Invalid exchange token'), requestId, 401);
        return ok(undefined);
      }
      const minted = await deps.exchangeFile.writeFor(slug);
      if (!minted.ok) {
        deps.sessionManager.revoke(slug, exchanged.value.sessionId);
        return minted;
      }
      void reply.setCookie(sessionCookieName(slug), exchanged.value.sessionId, {
        httpOnly: true,
        sameSite: 'strict',
        path: '/',
        maxAge: SESSION_TTL_HOURS * 60 * 60,
      });
      return ok({ actor: deps.actor, expiresAt: exchanged.value.expiresAt.toISOString() });
    },
  );

  registerTableRoute(scope, tableRoute(SESSION_ROUTES, 'DELETE', '/session'), (request, reply) => {
    const slug = requestState(request).scope?.workspaceSlug;
    if (slug === undefined) {
      return Promise.resolve(err(appError('forbidden', 'Authentication required')));
    }
    const name = sessionCookieName(slug);
    const sessionId = request.cookies[name];
    if (sessionId !== undefined) {
      deps.sessionManager.revoke(slug, sessionId);
    }
    void reply.clearCookie(name, { path: '/' });
    return Promise.resolve(ok(null));
  });

  registerTableRoute(scope, tableRoute(SESSION_ROUTES, 'GET', '/health'), async (request) => {
    const state = requestState(request);
    const slug = state.routeSlug;
    if (slug === undefined) {
      return err(appError('invariant_violated', 'Health route mounted without a workspace slug'));
    }
    const ctx = state.useCaseContext ?? {
      actor: deps.actor,
      workspaceId: slug,
      requestId: state.requestId,
    };
    const report = await deps.health.check(ctx);
    const version = await deps.schemaVersionOf(slug);
    const body: HealthResponse = {
      status: version.ok ? report.status : 'down',
      schemaVersion: version.ok ? version.value : SCHEMA_VERSION_UNAVAILABLE,
      checks: report.checks.map((check) => ({
        name: check.id,
        status: check.status,
        ...(check.detail === undefined ? {} : { detail: check.detail }),
      })),
    };
    return ok(body);
  });
}
