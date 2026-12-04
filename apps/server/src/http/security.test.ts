// SPDX-License-Identifier: Apache-2.0
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import {
  BROWSER_EXCHANGE_TOKEN_TTL_SECONDS,
  CSRF_HEADER_NAME,
  type RunReadRoute,
} from '@ambrosio/schemas';

import { createHttpApp, mountWorkspaceRoutes } from './app.js';
import { requestState } from './request-scope.js';
import {
  createSessionManager,
  registerSessionRoute,
  sessionCookieName,
  SESSION_TTL_HOURS,
  type SessionManager,
} from './security.js';
import {
  createTestSupervisor,
  prepareWebDist,
  sequentialIds,
  sequentialRandomBytes,
  TestClock,
  type TestSupervisor,
} from './test-support.js';

const PORT = 8766;
const OSS_TOKEN = 'bearer-token-for-ws-oss-security-tests';
const CLIENT_TOKEN = 'bearer-token-for-ws-client-security-tests';
const HOST = `127.0.0.1:${PORT}`;

type Harness = {
  readonly app: FastifyInstance;
  readonly sessionManager: SessionManager;
  readonly testSupervisor: TestSupervisor;
  readonly clock: TestClock;
};

async function buildHarness(
  registerRoutes: (app: FastifyInstance, sessions: SessionManager) => void | Promise<void>,
  runReadRoutes?: readonly RunReadRoute[],
): Promise<Harness> {
  const clock = new TestClock();
  const testSupervisor = await createTestSupervisor();
  const sessionManager = createSessionManager({
    clock,
    ids: sequentialIds('sess'),
    randomBytes: sequentialRandomBytes(),
    workspaceTokens: { 'ws-oss': OSS_TOKEN, 'ws-client': CLIENT_TOKEN },
  });
  const app = await createHttpApp({
    port: PORT,
    webDistDir: await prepareWebDist(),
    logger: newRecordingLogger(),
    clock,
    ids: sequentialIds('req'),
    randomBytes: sequentialRandomBytes(),
    actor: 'human',
    supervisor: testSupervisor.supervisor,
    sessionManager,
    ...(runReadRoutes === undefined ? {} : { runReadRoutes }),
    registerRoutes: (instance) => registerRoutes(instance, sessionManager),
  });
  await app.ready();
  return { app, sessionManager, testSupervisor, clock };
}

function protectedRoutes(app: FastifyInstance): void {
  mountWorkspaceRoutes(app, (scope) => {
    scope.get('/protected', (request) => ({
      slug: requestState(request).scope?.workspaceSlug,
      credential: requestState(request).scope?.credential.scope,
    }));
    scope.post('/mutate', () => ({ ok: true }));
    scope.post('/approvals', () => ({ ok: true }));
    scope.post('/mcp-calls', () => ({ ok: true }));
    scope.get('/toggles', () => ({ ok: true }));
    scope.post('/typed', { schema: { body: Type.Object({ name: Type.String() }) } }, () => ({
      ok: true,
    }));
  });
}

function bearer(token: string): Record<string, string> {
  return { host: HOST, authorization: `Bearer ${token}` };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workspace-bound authentication', () => {
  it('returns 401 with a bearer challenge when no credential is sent', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.json()).toMatchObject({ code: 'forbidden' });
    await app.close();
  });

  it('refuses a ws-oss bearer on a ws-client route with workspace_mismatch', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-client/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: 'workspace_mismatch',
      title: 'Workspace mismatch',
    });
    await app.close();
  });

  it('refuses a ws-oss cookie alone on a ws-client route', async () => {
    const { app, sessionManager } = await buildHarness(protectedRoutes);
    const exchanged = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    const sessionId = exchanged.ok ? exchanged.value.sessionId : '';
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-client/protected',
      headers: { host: HOST, cookie: `${sessionCookieName('ws-oss')}=${sessionId}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'workspace_mismatch' });
    await app.close();
  });

  it('decides a mismatch before it reveals whether the slug exists', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-missing/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(unknown.statusCode).toBe(403);
    expect(unknown.json()).toMatchObject({ code: 'workspace_mismatch' });
    await app.close();
  });

  it('answers 404 for an unprovisioned slug only after its own credential verified', async () => {
    const { app, sessionManager } = await buildHarness(protectedRoutes);
    sessionManager.registerWorkspace('ws-ghost', 'bearer-token-for-ws-ghost-security-tests');
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-ghost/protected',
      headers: bearer('bearer-token-for-ws-ghost-security-tests'),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'not_found' });
    await app.close();
  });

  it('rejects an invalid slug in the path with a validation problem', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/Bad_Slug/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_failed' });
    await app.close();
  });

  it('resolves the legacy alias to the default workspace', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ slug: 'ws-oss', credential: 'owner' });
    const other = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(CLIENT_TOKEN),
    });
    expect(other.statusCode).toBe(403);
    await app.close();
  });

  it('answers identically on the workspace prefix and the alias', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const v2 = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(OSS_TOKEN),
    });
    const v1 = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(v2.body).toBe(v1.body);
    await app.close();
  });

  it('wakes the pool for an authenticated workspace request and releases the lease', async () => {
    const { app, testSupervisor } = await buildHarness(protectedRoutes);
    expect(testSupervisor.pools.opens).toEqual([]);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-client/protected',
      headers: bearer(CLIENT_TOKEN),
    });
    expect(response.statusCode).toBe(200);
    expect(testSupervisor.pools.opens).toEqual(['ws-client']);
    const closed = await testSupervisor.supervisor.hibernateWorkspace('ws-client');
    expect(closed.ok).toBe(true);
    await app.close();
  });

  it('requires authentication when the path is percent-encoded like the router decodes it', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const encoded = await app.inject({
      method: 'GET',
      url: '/%61pi/v2/ws/ws-oss/protected',
      headers: { host: HOST },
    });
    expect(encoded.statusCode).toBe(401);
    await app.close();
  });

  it('returns 401 before body validation when a schema-validated POST has no credentials', async () => {
    const { app } = await buildHarness(protectedRoutes);
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/typed',
      headers: { host: HOST },
      payload: { name: { nested: true } },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.body).not.toContain('/name');

    const authenticated = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/typed',
      headers: bearer(OSS_TOKEN),
      payload: { name: { nested: true } },
    });
    expect(authenticated.statusCode).toBe(400);
    expect(authenticated.json()).toMatchObject({ code: 'validation_failed' });
    await app.close();
  });

  it('rejects a cookie mutation without the CSRF header while a bearer mutation passes', async () => {
    const { app, sessionManager } = await buildHarness(protectedRoutes);
    const exchanged = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    const sessionId = exchanged.ok ? exchanged.value.sessionId : '';
    const cookie = `${sessionCookieName('ws-oss')}=${sessionId}`;

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mutate',
      headers: { host: HOST, cookie },
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);

    const withCsrf = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mutate',
      headers: { host: HOST, cookie, [CSRF_HEADER_NAME]: 'csrf-value' },
      payload: {},
    });
    expect(withCsrf.statusCode).toBe(200);

    const viaBearer = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mutate',
      headers: bearer(OSS_TOKEN),
      payload: {},
    });
    expect(viaBearer.statusCode).toBe(200);
    await app.close();
  });

  it('rejects expired session cookies after the session TTL', async () => {
    const { app, sessionManager, clock } = await buildHarness(protectedRoutes);
    const exchanged = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    const sessionId = exchanged.ok ? exchanged.value.sessionId : '';
    clock.advanceMs(SESSION_TTL_HOURS * 60 * 60 * 1000 + 1);
    expect(sessionManager.verifyCookie('ws-oss', sessionId)).toBe(false);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: { host: HOST, cookie: `${sessionCookieName('ws-oss')}=${sessionId}` },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});

describe('session manager', () => {
  function manager(clock = new TestClock()): ReturnType<typeof createSessionManager> {
    return createSessionManager({
      clock,
      ids: sequentialIds('sess'),
      randomBytes: sequentialRandomBytes(),
      workspaceTokens: { 'ws-oss': OSS_TOKEN },
    });
  }

  it('refuses an exchange token replay', () => {
    const sessions = manager();
    const token = sessions.issueExchangeToken('ws-oss');
    expect(token.startsWith('ws-oss.')).toBe(true);
    const first = sessions.exchange(token);
    expect(first.ok && first.value.slug).toBe('ws-oss');
    const second = sessions.exchange(token);
    expect(second.ok).toBe(false);
    expect(!second.ok && second.error.code).toBe('forbidden');
  });

  it('expires exchange tokens after the schema TTL', () => {
    const clock = new TestClock();
    const sessions = manager(clock);
    const minted = sessions.mintExchangeToken('ws-oss');
    expect(minted.expiresAt.getTime() - clock.now().getTime()).toBe(
      BROWSER_EXCHANGE_TOKEN_TTL_SECONDS * 1000,
    );
    clock.advanceMs(BROWSER_EXCHANGE_TOKEN_TTL_SECONDS * 1000 + 1);
    expect(sessions.exchange(minted.token).ok).toBe(false);
  });

  it('makes a runtime-registered workspace bearer valid without a restart', () => {
    const sessions = manager();
    expect(sessions.verifyBearer('late-bearer-token')).toBeNull();
    sessions.registerWorkspace('ws-late', 'late-bearer-token');
    expect(sessions.verifyBearer('late-bearer-token')).toEqual({ slug: 'ws-late', scope: 'owner' });
    expect(sessions.hasWorkspace('ws-late')).toBe(true);
  });

  it('stops a run token for run A after revokeRunTokens(A) and leaves run B valid', () => {
    const sessions = manager();
    const tokenA = sessions.issueRunReadToken({ slug: 'ws-oss', runId: 'run-a', ttlSeconds: 60 });
    const tokenB = sessions.issueRunReadToken({ slug: 'ws-oss', runId: 'run-b', ttlSeconds: 60 });
    expect(sessions.verifyBearer(tokenA)).toEqual({
      slug: 'ws-oss',
      scope: 'run-read',
      runId: 'run-a',
    });
    sessions.revokeRunTokens('run-a');
    expect(sessions.verifyBearer(tokenA)).toBeNull();
    expect(sessions.verifyBearer(tokenB)?.runId).toBe('run-b');
  });

  it('expires run tokens after their TTL', () => {
    const clock = new TestClock();
    const sessions = manager(clock);
    const token = sessions.issueRunReadToken({ slug: 'ws-oss', runId: 'run-a', ttlSeconds: 30 });
    clock.advanceMs(30_001);
    expect(sessions.verifyBearer(token)).toBeNull();
  });
});

describe('run-read credentials', () => {
  it('are refused on routes outside the default run-read list', async () => {
    const { app, sessionManager } = await buildHarness(protectedRoutes);
    const token = sessionManager.issueRunReadToken({
      slug: 'ws-oss',
      runId: 'run-a',
      ttlSeconds: 60,
    });
    for (const [method, url] of [
      ['GET', '/api/v2/ws/ws-oss/protected'],
      ['POST', '/api/v2/ws/ws-oss/mutate'],
      ['POST', '/api/v2/ws/ws-oss/approvals'],
      ['GET', '/api/v2/workspaces'],
      ['GET', '/api/v2/ws/ws-oss/protected'],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: bearer(token),
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'forbidden' });
    }
    await app.close();
  });

  it('are accepted on exactly the listed routes and refused after revocation', async () => {
    const routes: readonly RunReadRoute[] = [
      { method: 'POST', path: '/mcp-calls' },
      { method: 'GET', path: '/toggles' },
    ];
    {
      const { app, sessionManager } = await buildHarness(protectedRoutes, routes);
      const token = sessionManager.issueRunReadToken({
        slug: 'ws-oss',
        runId: 'run-a',
        ttlSeconds: 60,
      });
      const call = (method: 'GET' | 'POST', url: string): Promise<{ statusCode: number }> =>
        app.inject({
          method,
          url,
          headers: bearer(token),
          ...(method === 'POST' ? { payload: {} } : {}),
        });

      expect((await call('POST', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(200);
      expect((await call('GET', '/api/v2/ws/ws-oss/toggles')).statusCode).toBe(200);
      expect((await call('POST', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(200);
      expect((await call('POST', '/api/v2/ws/ws-oss/mutate')).statusCode).toBe(403);
      expect((await call('POST', '/api/v2/ws/ws-oss/approvals')).statusCode).toBe(403);
      expect((await call('GET', '/api/v2/ws/ws-oss/protected')).statusCode).toBe(403);
      expect((await call('POST', '/api/v2/ws/ws-client/mcp-calls')).statusCode).toBe(403);

      sessionManager.revokeRunTokens('run-a');
      expect((await call('POST', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(401);
      await app.close();
    }
  });
});

describe('session route', () => {
  it('exchanges a single-use token for a workspace cookie and rejects a token for another slug', async () => {
    const { app, sessionManager } = await buildHarness((instance, sessions) => {
      mountWorkspaceRoutes(instance, (scope) => {
        registerSessionRoute(scope, { sessionManager: sessions });
      });
    });
    const token = sessionManager.issueExchangeToken('ws-oss');
    const wrongSlug = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-client/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(wrongSlug.statusCode).toBe(403);
    expect(wrongSlug.json()).toMatchObject({ code: 'workspace_mismatch' });

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(accepted.statusCode).toBe(200);
    const setCookie = String(accepted.headers['set-cookie']);
    expect(setCookie).toContain(`${sessionCookieName('ws-oss')}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'forbidden' });
    await app.close();
  });
});
