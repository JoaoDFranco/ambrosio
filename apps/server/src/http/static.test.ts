// SPDX-License-Identifier: Apache-2.0
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { registerProblemHandler } from './problem.js';
import { registerStatic } from './static.js';
import { prepareWebDist } from './test-support.js';

async function buildStaticApp(): Promise<FastifyInstance> {
  const webDistDir = await prepareWebDist();
  const app = Fastify();
  app.addHook('onRequest', (request, _reply, done) => {
    (request as typeof request & { requestId: string }).requestId = 'req-static';
    done();
  });
  registerProblemHandler(app);
  await registerStatic(app, { webDistDir });
  app.get('/api/v2/workspaces', () => ({ items: [] }));
  await app.ready();
  return app;
}

describe('static assets', () => {
  it('answers an unknown workspace API path with problem+json instead of the SPA shell', async () => {
    const app = await buildStaticApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/x/nope',
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ code: 'not_found' });
    expect(response.body).not.toContain('<!doctype html>');
    await app.close();
  });

  it('adds no SPA security headers to responses under /api/v2', async () => {
    const app = await buildStaticApp();
    const response = await app.inject({ method: 'GET', url: '/api/v2/workspaces' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBeUndefined();
    await app.close();
  });

  it('serves the SPA shell with security headers for client routes', async () => {
    const app = await buildStaticApp();
    const response = await app.inject({
      method: 'GET',
      url: '/console/route',
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<!doctype html>');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    await app.close();
  });
});
