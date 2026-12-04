// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import cookie from '@fastify/cookie';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import type { Logger } from '@ambrosio/app-kit';
import type { WorkspaceSupervisor } from '@ambrosio/app-platform';
import type { Clock, IdGenerator, Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import { API_V2_WORKSPACE_PREFIX, type MountPrefix, type RunReadRoute } from '@ambrosio/schemas';

import { registerLoopbackHeaderGuard } from './loopback-header-guard.js';
import { registerProblemHandler } from './problem.js';
import { requestState } from './request-scope.js';
import { createSessionManager, registerSecurity, type SessionManager } from './security.js';
import { registerStatic } from './static.js';

export const HTTP_BIND_HOST = '127.0.0.1' as const;

const REQUEST_ID_HEADER = 'x-request-id' as const;

const PINO_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.Authorization',
  'req.headers.cookie',
  'req.headers.Cookie',
  'res.headers.set-cookie',
  'res.headers.Set-Cookie',
  'req.body.token',
  'body.token',
  'req.body.exchangeToken',
  'body.exchangeToken',
  'res.body.exchangeToken',
];

function requestIdOf(request: FastifyRequest): string {
  return requestState(request).requestId;
}

const SENSITIVE_BODY_FIELDS = ['token', 'exchangeToken'] as const;

export type HttpAppOptions = {
  readonly port: number;
  readonly webDistDir: string;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly actor: string;
  readonly supervisor: Pick<WorkspaceSupervisor, 'acquire' | 'release' | 'defaultSlug'>;
  readonly workspaceTokens?: Readonly<Record<string, string>>;
  readonly registerRoutes: (app: FastifyInstance) => void | Promise<void>;
  readonly sessionManager?: SessionManager;
  readonly runReadRoutes?: readonly RunReadRoute[];
};

/**
 * Mounts a route module under the workspace prefix. The module receives the prefix it is mounted
 * under and must never hard-code one. Registering the same route twice fails at boot.
 */
export function mountWorkspaceRoutes(
  app: FastifyInstance,
  plugin: (scope: FastifyInstance, prefix: MountPrefix) => void | Promise<void>,
): void {
  void app.register(async (scope) => plugin(scope, 'v2-workspace'), {
    prefix: API_V2_WORKSPACE_PREFIX,
  });
}

function createRequestId(): string {
  return randomUUID();
}

/** Builds the localhost Fastify application with security, problems and static UI. */
export async function createHttpApp(options: HttpAppOptions): Promise<FastifyInstance> {
  const sessionManager =
    options.sessionManager ??
    createSessionManager({
      clock: options.clock,
      ids: options.ids,
      randomBytes: options.randomBytes,
      workspaceTokens: options.workspaceTokens ?? {},
    });

  const app = Fastify({
    ajv: { customOptions: { removeAdditional: false } },
    logger: {
      level: 'info',
      redact: {
        paths: [...PINO_REDACT_PATHS],
        censor: '[REDACTED]',
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  registerLoopbackHeaderGuard(app, { port: options.port });

  await app.register(cookie);

  app.addHook('onRequest', (request, reply, done) => {
    const requestId = createRequestId();
    requestState(request).requestId = requestId;
    void reply.header(REQUEST_ID_HEADER, requestId);
    done();
  });

  app.addHook('onResponse', (request, _reply, done) => {
    const rawBody = request.body;
    const redacted: Record<string, string> = {};
    if (rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      for (const field of SENSITIVE_BODY_FIELDS) {
        if (field in (rawBody as Record<string, unknown>)) {
          redacted[field] = '[REDACTED]';
        }
      }
    }
    const body = Object.keys(redacted).length > 0 ? redacted : undefined;
    options.logger.info('http request', {
      method: request.method,
      url: request.url,
      requestId: requestIdOf(request),
      headers: {
        authorization: '[REDACTED]',
        cookie: '[REDACTED]',
      },
      ...(body === undefined ? {} : { body }),
    });
    done();
  });

  registerSecurity(app, {
    sessionManager,
    supervisor: options.supervisor,
    actor: options.actor,
    ...(options.runReadRoutes === undefined ? {} : { runReadRoutes: options.runReadRoutes }),
  });

  registerProblemHandler(app);

  await registerStatic(app, { webDistDir: options.webDistDir });

  await options.registerRoutes(app);

  return app;
}

/** Listens on the localhost bind address only. */
export async function listenLocal(app: FastifyInstance, port: number): Promise<Result<string>> {
  try {
    const address = await app.listen({ host: HTTP_BIND_HOST, port });
    return ok(address);
  } catch (cause) {
    return err(appError('unavailable', 'Failed to listen on localhost', undefined, cause));
  }
}

export { createSessionManager, registerSecurity, type SessionManager };
