// SPDX-License-Identifier: Apache-2.0
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { registerLoopbackHeaderGuard } from './loopback-header-guard.js';
import { registerProblemHandler } from './problem.js';

const PORT = 8771;

async function buildGuarded(): Promise<FastifyInstance> {
  const app = Fastify();
  app.addHook('onRequest', (request, _reply, done) => {
    (request as typeof request & { requestId: string }).requestId = 'req-1';
    done();
  });
  registerLoopbackHeaderGuard(app, { port: PORT });
  registerProblemHandler(app);
  app.get('/api/v2/ws/ws-oss/ping', () => ({ ok: true }));
  app.get('/asset.js', () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('loopback header guard', () => {
  it('refuses a non-loopback socket with problem+json', async () => {
    const app = await buildGuarded();
    const response = await app.inject({
      method: 'GET',
      url: '/asset.js',
      remoteAddress: '10.1.2.3',
      headers: { host: `127.0.0.1:${PORT}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ code: 'forbidden' });
    await app.close();
  });

  it('refuses a foreign Host header used for DNS rebinding', async () => {
    const app = await buildGuarded();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/ping',
      headers: { host: `attacker.example:${PORT}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: 'forbidden',
      details: { reason: 'host_not_allowed' },
    });
    await app.close();
  });

  it('refuses a Host header with the wrong port', async () => {
    const app = await buildGuarded();
    const response = await app.inject({
      method: 'GET',
      url: '/asset.js',
      headers: { host: '127.0.0.1:9999' },
    });
    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it('refuses foreign and null Origin values on API and static paths alike', async () => {
    const app = await buildGuarded();
    for (const url of ['/api/v2/ws/ws-oss/ping', '/asset.js']) {
      for (const origin of ['http://attacker.example:8771', 'null', `https://127.0.0.1:${PORT}`]) {
        const response = await app.inject({
          method: 'GET',
          url,
          headers: { host: `127.0.0.1:${PORT}`, origin },
        });
        expect(response.statusCode).toBe(403);
        expect(response.headers['content-type']).toContain('application/problem+json');
      }
    }
    await app.close();
  });

  it('refuses every OPTIONS request', async () => {
    const app = await buildGuarded();
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/asset.js',
      headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });

  it('allows loopback sockets with loopback Host and Origin pairs', async () => {
    const app = await buildGuarded();
    const pairs: ReadonlyArray<{ remote: string; host: string; origin?: string }> = [
      { remote: '127.0.0.1', host: `127.0.0.1:${PORT}` },
      { remote: '::1', host: `localhost:${PORT}`, origin: `http://localhost:${PORT}` },
      {
        remote: '::ffff:127.0.0.1',
        host: `127.0.0.1:${PORT}`,
        origin: `http://127.0.0.1:${PORT}`,
      },
    ];
    for (const pair of pairs) {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v2/ws/ws-oss/ping',
        remoteAddress: pair.remote,
        headers: {
          host: pair.host,
          ...(pair.origin === undefined ? {} : { origin: pair.origin }),
        },
      });
      expect(response.statusCode).toBe(200);
    }
    await app.close();
  });
});
