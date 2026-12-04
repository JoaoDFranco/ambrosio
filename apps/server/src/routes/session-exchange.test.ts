// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import {
  BROWSER_EXCHANGE_TOKEN_TTL_SECONDS,
  CSRF_HEADER_NAME,
  ExchangeTokenSchema,
  type RunReadRoute,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import { createHttpApp, mountWorkspaceRoutes } from '../http/app.js';
import {
  createSessionManager,
  registerSessionRoute,
  sessionCookieName,
  type SessionManager,
} from '../http/security.js';
import {
  createTestSupervisor,
  prepareWebDist,
  sequentialIds,
  sequentialRandomBytes,
  TestClock,
} from '../http/test-support.js';
import { registerSessionExchangeRoute } from './session-exchange.js';

const PORT = 8772;
const HOST = `127.0.0.1:${PORT}`;
const OSS_TOKEN = 'bearer-token-for-ws-oss-exchange-tests';
const CLIENT_TOKEN = 'bearer-token-for-ws-client-exchange-tests';

async function buildApp(runReadRoutes?: readonly RunReadRoute[]): Promise<{
  app: FastifyInstance;
  sessionManager: SessionManager;
  clock: TestClock;
  logger: ReturnType<typeof newRecordingLogger>;
}> {
  const clock = new TestClock();
  const logger = newRecordingLogger();
  const { supervisor } = await createTestSupervisor();
  const sessionManager = createSessionManager({
    clock,
    ids: sequentialIds('sess'),
    randomBytes: sequentialRandomBytes(),
    workspaceTokens: { 'ws-oss': OSS_TOKEN, 'ws-client': CLIENT_TOKEN },
  });
  const app = await createHttpApp({
    port: PORT,
    webDistDir: await prepareWebDist(),
    logger,
    clock,
    ids: sequentialIds('req'),
    randomBytes: sequentialRandomBytes(),
    actor: 'human',
    supervisor,
    sessionManager,
    ...(runReadRoutes === undefined ? {} : { runReadRoutes }),
    registerRoutes: (instance) => {
      mountWorkspaceRoutes(instance, (scope) => {
        registerSessionRoute(scope, { sessionManager });
        registerSessionExchangeRoute(scope, { sessionManager });
      });
    },
  });
  await app.ready();
  return { app, sessionManager, clock, logger };
}

async function mint(app: FastifyInstance, slug: string, token: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v2/ws/${slug}/session/exchange-token`,
    headers: { host: HOST, authorization: `Bearer ${token}` },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ exchangeToken: string }>().exchangeToken;
}

describe('exchange-token route', () => {
  it('mints a token that the session route accepts once', async () => {
    const { app } = await buildApp();
    const exchangeToken = await mint(app, 'ws-oss', OSS_TOKEN);
    expect(Value.Check(ExchangeTokenSchema, exchangeToken)).toBe(true);
    expect(exchangeToken.startsWith('ws-oss.')).toBe(true);

    const first = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
    expect(first.statusCode).toBe(200);
    expect(String(first.headers['set-cookie'])).toContain(sessionCookieName('ws-oss'));

    const second = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
    expect(second.statusCode).toBe(401);
    await app.close();
  });

  it('reports the expiry as the schema TTL after the mint time and sets no cookie', async () => {
    const { app, clock } = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session/exchange-token',
      headers: { host: HOST, authorization: `Bearer ${OSS_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ expiresAt: string }>();
    expect(Date.parse(body.expiresAt) - clock.now().getTime()).toBe(
      BROWSER_EXCHANGE_TOKEN_TTL_SECONDS * 1000,
    );
    expect(response.headers['set-cookie']).toBeUndefined();
    await app.close();
  });

  it('keeps two tokens minted before use valid until the TTL passes', async () => {
    const { app, clock } = await buildApp();
    const first = await mint(app, 'ws-oss', OSS_TOKEN);
    const second = await mint(app, 'ws-oss', OSS_TOKEN);
    expect(first).not.toBe(second);

    const used = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: first },
    });
    expect(used.statusCode).toBe(200);

    clock.advanceMs(BROWSER_EXCHANGE_TOKEN_TTL_SECONDS * 1000 + 1);
    const expired = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: second },
    });
    expect(expired.statusCode).toBe(401);
    await app.close();
  });

  it('refuses a cookie-authenticated call', async () => {
    const { app } = await buildApp();
    const exchangeToken = await mint(app, 'ws-oss', OSS_TOKEN);
    const session = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
    const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session/exchange-token',
      headers: { host: HOST, cookie, [CSRF_HEADER_NAME]: 'csrf-value' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'forbidden' });
    await app.close();
  });

  it('refuses a run-read credential even on a route it may call', async () => {
    const { app, sessionManager } = await buildApp([
      { method: 'POST', path: '/session/exchange-token' },
    ]);
    const token = sessionManager.issueRunReadToken({
      slug: 'ws-oss',
      runId: 'run-a',
      ttlSeconds: 60,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session/exchange-token',
      headers: { host: HOST, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('answers 401 for a malformed exchange token on the session route', async () => {
    const { app } = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: 'not-a-token' },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('refuses a token minted for one slug on another with workspace_mismatch', async () => {
    const { app } = await buildApp();
    const exchangeToken = await mint(app, 'ws-oss', OSS_TOKEN);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-client/session',
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'workspace_mismatch' });
    await app.close();
  });

  it('refuses a bearer minted for another workspace', async () => {
    const { app } = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-client/session/exchange-token',
      headers: { host: HOST, authorization: `Bearer ${OSS_TOKEN}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'workspace_mismatch' });
    await app.close();
  });

  it('serves the default workspace on the legacy alias', async () => {
    const { app } = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session/exchange-token',
      headers: { host: HOST, authorization: `Bearer ${OSS_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ exchangeToken: string }>().exchangeToken).toMatch(/^ws-oss\./);
    await app.close();
  });

  it('never writes the minted token into captured logs', async () => {
    const { app, logger } = await buildApp();
    const exchangeToken = await mint(app, 'ws-oss', OSS_TOKEN);
    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(exchangeToken);
    expect(serialized).not.toContain(exchangeToken.split('.')[1] ?? 'missing');
    await app.close();
  });
});
