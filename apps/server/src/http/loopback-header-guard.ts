// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { appError } from '@ambrosio/kernel';

import { sendProblem } from './problem.js';

export type LoopbackHeaderGuardOptions = {
  readonly port: number;
};

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function requestIdOf(request: FastifyRequest): string {
  return (request as FastifyRequest & { requestId?: string }).requestId ?? request.id;
}

/**
 * Refuses every request that does not come from a loopback socket with a loopback Host and,
 * when present, a loopback Origin. This blocks DNS-rebinding and cross-origin use of the local
 * server, including static assets. Preflight requests are never answered.
 */
export function registerLoopbackHeaderGuard(
  app: FastifyInstance,
  options: LoopbackHeaderGuardOptions,
): void {
  const allowedHosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`]);
  const allowedOrigins = new Set([
    `http://127.0.0.1:${options.port}`,
    `http://localhost:${options.port}`,
  ]);

  app.addHook('onRequest', (request, reply, done) => {
    const remote = request.socket.remoteAddress;
    if (remote === undefined || !LOOPBACK_ADDRESSES.has(remote)) {
      sendProblem(
        reply,
        appError('forbidden', 'Remote address not allowed', { reason: 'remote_not_allowed' }),
        requestIdOf(request),
      );
      done();
      return;
    }

    if (request.method === 'OPTIONS') {
      sendProblem(reply, appError('forbidden', 'Preflight not allowed'), requestIdOf(request));
      done();
      return;
    }

    const host = request.headers.host;
    if (host === undefined || !allowedHosts.has(host)) {
      sendProblem(
        reply,
        appError('forbidden', 'Host not allowed', { reason: 'host_not_allowed' }),
        requestIdOf(request),
      );
      done();
      return;
    }

    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      sendProblem(
        reply,
        appError('forbidden', 'Origin not allowed', { reason: 'origin_not_allowed' }),
        requestIdOf(request),
      );
      done();
      return;
    }

    done();
  });
}
