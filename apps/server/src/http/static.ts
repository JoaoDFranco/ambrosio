// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';

import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { appError } from '@ambrosio/kernel';

import { sendProblem } from './problem.js';

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
} as const;

export type RegisterStaticOptions = {
  readonly webDistDir: string;
};

function acceptsHtml(accept: string | undefined): boolean {
  if (accept === undefined) {
    return false;
  }
  return accept.includes('text/html');
}

function isApiUrl(url: string): boolean {
  const path = url.split('?')[0] ?? url;
  return path === '/api' || path.startsWith('/api/');
}

function requestIdOf(request: FastifyRequest): string {
  return (request as FastifyRequest & { requestId: string }).requestId;
}

/** Serves the built web console with security headers and SPA fallback. */
export async function registerStatic(
  app: FastifyInstance,
  options: RegisterStaticOptions,
): Promise<void> {
  app.addHook('onSend', (request, reply, payload, done) => {
    if (isApiUrl(request.url)) {
      done(null, payload);
      return;
    }
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      void reply.header(name, value);
    }
    done(null, payload);
  });

  await app.register(fastifyStatic, {
    root: options.webDistDir,
    prefix: '/',
    decorateReply: false,
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (isApiUrl(request.url)) {
      sendProblem(reply, appError('not_found', 'Route not found'), requestIdOf(request));
      return;
    }
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      acceptsHtml(request.headers.accept)
    ) {
      const html = await readFile(`${options.webDistDir}/index.html`, 'utf8');
      await reply.code(200).type('text/html; charset=utf-8').send(html);
      return;
    }
    await reply.code(404).send('Not Found');
  });
}
