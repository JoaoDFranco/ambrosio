// SPDX-License-Identifier: Apache-2.0
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import { CSRF_HEADER_NAME } from '@ambrosio/schemas';

import { createHttpApp, HTTP_BIND_HOST, listenLocal, mountWorkspaceRoutes } from './app.js';
import { createSessionManager, sessionCookieName } from './security.js';
import { createTestSupervisor, prepareWebDist, sequentialIds, TestClock } from './test-support.js';

const PORT = 8765;
const OSS_TOKEN = 'test-bearer-token-value-32chars!!';

async function buildApp(
  registerRoutes: (app: Awaited<ReturnType<typeof createHttpApp>>) => void | Promise<void>,
): Promise<{
  app: Awaited<ReturnType<typeof createHttpApp>>;
  logger: ReturnType<typeof newRecordingLogger>;
  sessionToken: string;
  sessionManager: ReturnType<typeof createSessionManager>;
}> {
  const webDistDir = await prepareWebDist();
  const logger = newRecordingLogger();
  const clock = new TestClock();
  const sessionToken = OSS_TOKEN;
  const { supervisor } = await createTestSupervisor(['ws-oss']);
  const sessionManager = createSessionManager({
    clock,
    ids: sequentialIds('sess'),
    randomBytes: () => new Uint8Array(32).fill(9),
    workspaceTokens: { 'ws-oss': sessionToken },
  });
  const app = await createHttpApp({
    port: PORT,
    webDistDir,
    logger,
    clock,
    ids: sequentialIds('req'),
    randomBytes: () => new Uint8Array(32).fill(9),
    actor: 'human.test',
    supervisor,
    sessionManager,
    registerRoutes: (instance) => registerRoutes(instance),
  });
  await app.ready();
  return { app, logger, sessionToken, sessionManager };
}

function hostHeader(): string {
  return `127.0.0.1:${PORT}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('listenLocal', () => {
  it('always binds 127.0.0.1', async () => {
    const app = Fastify();
    const listen = vi.spyOn(app, 'listen').mockImplementation(() => {
      return Promise.resolve(`http://${HTTP_BIND_HOST}:${PORT}`) as never;
    });
    const result = await listenLocal(app, PORT);
    expect(result.ok).toBe(true);
    expect(listen).toHaveBeenCalledWith({ host: HTTP_BIND_HOST, port: PORT });
    await app.close();
  });
});

describe('createHttpApp', () => {
  it('returns 404 problem+json for unknown API routes and falls back to index.html for client routes', async () => {
    const { app } = await buildApp((instance) => {
      instance.get('/api/v2/ws/ws-oss/known', () => ({ ok: true }));
    });

    const api = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/missing',
      headers: { host: hostHeader(), authorization: 'Bearer test-bearer-token-value-32chars!!' },
    });
    expect(api.statusCode).toBe(404);
    expect(api.headers['content-type']).toContain('application/problem+json');
    expect(api.json()).toMatchObject({ code: 'not_found' });

    const page = await app.inject({
      method: 'GET',
      url: '/console/route',
      headers: { host: hostHeader(), accept: 'text/html' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<!doctype html>');

    const postPage = await app.inject({
      method: 'POST',
      url: '/console/route',
      headers: { host: hostHeader(), accept: 'text/html' },
    });
    expect(postPage.statusCode).toBe(404);
    expect(postPage.body).not.toContain('<!doctype html>');

    await app.close();
  });

  it('adds CSP and nosniff headers on static responses', async () => {
    const { app } = await buildApp(() => {});

    const page = await app.inject({
      method: 'GET',
      url: '/index.html',
      headers: { host: hostHeader() },
    });
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');

    await app.close();
  });

  it('sets x-request-id on responses and redacts authorization and cookie values in logs', async () => {
    const { app, logger } = await buildApp(() => {});

    const response = await app.inject({
      method: 'GET',
      url: '/index.html',
      headers: {
        host: hostHeader(),
        authorization: 'Bearer secret-value',
        cookie: `${sessionCookieName('ws-oss')}=abc`,
      },
    });
    expect(response.headers['x-request-id']).toBeTypeOf('string');

    const entry = logger.entries.find((item) => item.message === 'http request');
    expect(entry).toBeDefined();
    const serialized = JSON.stringify(entry?.fields);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain(`${sessionCookieName('ws-oss')}=abc`);

    await app.close();
  });
});

describe('security integration', () => {
  it('rejects foreign Host and cross-origin requests with 403', async () => {
    const { app } = await buildApp((instance) => {
      instance.get('/api/v2/ws/ws-oss/protected', () => ({ ok: true }));
    });

    const badHost = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: { host: 'evil.test:8765' },
    });
    expect(badHost.statusCode).toBe(403);

    const crossOrigin = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: {
        host: hostHeader(),
        origin: 'http://evil.test:8765',
        authorization: 'Bearer test-bearer-token-value-32chars!!',
      },
    });
    expect(crossOrigin.statusCode).toBe(403);

    await app.close();
  });

  it('requires session cookie or Bearer token on protected API routes', async () => {
    const { app } = await buildApp((instance) => {
      instance.get('/api/v2/ws/ws-oss/protected', () => ({ ok: true }));
    });

    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: { host: hostHeader() },
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('Bearer');
    expect(missing.json()).toMatchObject({ code: 'forbidden' });

    const bearer = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: {
        host: hostHeader(),
        authorization: 'Bearer test-bearer-token-value-32chars!!',
      },
    });
    expect(bearer.statusCode).toBe(200);

    await app.close();
  });

  it('rejects cookie-authenticated POST without CSRF while Bearer POST succeeds', async () => {
    const { app, sessionManager } = await buildApp((instance) => {
      instance.post('/api/v2/ws/ws-oss/protected', () => ({ ok: true }));
    });

    const exchange = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    expect(exchange.ok).toBe(true);
    const sessionId = exchange.ok ? exchange.value.sessionId : '';

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/protected',
      headers: {
        host: hostHeader(),
        cookie: `${sessionCookieName('ws-oss')}=${sessionId}`,
      },
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/protected',
      headers: {
        host: hostHeader(),
        authorization: 'Bearer test-bearer-token-value-32chars!!',
      },
      payload: {},
    });
    expect(allowed.statusCode).toBe(200);

    const withCsrf = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/protected',
      headers: {
        host: hostHeader(),
        cookie: `${sessionCookieName('ws-oss')}=${sessionId}`,
        [CSRF_HEADER_NAME]: 'csrf-token',
      },
      payload: {},
    });
    expect(withCsrf.statusCode).toBe(200);

    await app.close();
  });
});

describe('mountWorkspaceRoutes', () => {
  it('answers a mounted module under the workspace prefix', async () => {
    const { app } = await buildApp((instance) => {
      mountWorkspaceRoutes(instance, (scope, prefix) => {
        scope.get('/things/:id', (request) => ({
          id: (request.params as { id: string }).id,
          prefix,
        }));
      });
    });
    const headers = { host: hostHeader(), authorization: `Bearer ${OSS_TOKEN}` };
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/things/42',
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: '42', prefix: 'v2-workspace' });
    await app.close();
  });

  it('answers a request to the retired v1 prefix with a 404 problem', async () => {
    const { app } = await buildApp((instance) => {
      mountWorkspaceRoutes(instance, (scope) => {
        scope.get('/things', () => ({ ok: true }));
      });
    });
    const headers = { host: hostHeader(), authorization: `Bearer ${OSS_TOKEN}` };
    const response = await app.inject({ method: 'GET', url: '/api/v1/things', headers });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await app.close();
  });

  it('tells each mount which prefix it serves', async () => {
    const seen: string[] = [];
    const { app } = await buildApp((instance) => {
      mountWorkspaceRoutes(instance, (_scope, prefix) => {
        seen.push(prefix);
      });
    });
    expect(seen).toEqual(['v2-workspace']);
    await app.close();
  });

  it('throws at boot when the same module is mounted twice on one prefix', async () => {
    const mountOnce = (instance: Parameters<typeof mountWorkspaceRoutes>[0]): void => {
      mountWorkspaceRoutes(instance, (scope) => {
        scope.get('/things', () => ({ ok: true }));
      });
    };
    await expect(
      buildApp((instance) => {
        mountOnce(instance);
        mountOnce(instance);
      }),
    ).rejects.toThrow();
  });
});
