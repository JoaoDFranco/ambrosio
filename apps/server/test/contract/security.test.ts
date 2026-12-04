// SPDX-License-Identifier: Apache-2.0
// Security contract of the local server: loopback-only listening, Host and Origin allowlists, no
// cross-origin access, hardened session cookies, CSRF on cookie mutations, workspace scoping and
// problem responses that never leak secrets. Requests use in-process injection over fakes.
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SECRET_PATTERNS } from '@ambrosio/kernel';
import { CSRF_HEADER_NAME } from '@ambrosio/schemas';

import { buildContainer, type Container } from '../../src/container.js';
import { HTTP_BIND_HOST, createHttpApp, listenLocal } from '../../src/http/app.js';
import { SESSION_COOKIE_PREFIX } from '../../src/http/security.js';
import { prepareWebDist } from '../../src/http/test-support.js';
import { registerAllRoutes } from '../../src/routes/index.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type TempHome,
} from '../../src/test-support/server-fakes.js';

const PORT = 4319;
const WORKSPACE_A = 'acme-core';
const WORKSPACE_B = 'acme-study';
const HOST = `127.0.0.1:${PORT}`;
const SCOPED_READ = (slug: string): string => `/api/v2/ws/${slug}/toggles`;

type Fixture = {
  readonly temp: TempHome;
  readonly container: Container;
  readonly app: FastifyInstance;
  readonly bearerA: string;
  readonly bearerB: string;
};

async function createFixture(): Promise<Fixture> {
  const temp = await createTempHome();
  const config = await loadTestConfig(temp.home);
  const fakes = createServerFakes();
  await registerTestWorkspaces(fakes.files, temp.home, [WORKSPACE_A, WORKSPACE_B]);
  const built = await buildContainer(config, fakes.overrides);
  if (!built.ok) {
    throw new Error(`the container did not build: ${built.error.message}`);
  }
  const container = built.value;
  const tokenA = await container.session.provisionSessionToken(WORKSPACE_A);
  const tokenB = await container.session.provisionSessionToken(WORKSPACE_B);
  if (!tokenA.ok || !tokenB.ok) {
    throw new Error('the session tokens were not provisioned');
  }
  const app = await createHttpApp({
    port: PORT,
    webDistDir: await prepareWebDist(),
    logger: container.logger,
    clock: container.slots.clock,
    ids: container.ids,
    randomBytes: container.slots.randomBytes,
    actor: container.actor,
    supervisor: container.supervisor,
    sessionManager: container.sessionManager,
    registerRoutes: (instance) => {
      registerAllRoutes(instance, container);
    },
  });
  await app.ready();
  return { temp, container, app, bearerA: tokenA.value, bearerB: tokenB.value };
}

function bearerHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { host: HOST, authorization: `Bearer ${token}`, ...extra };
}

function cookieValue(response: LightMyRequestResponse, slug: string): string {
  const name = `${SESSION_COOKIE_PREFIX}${slug}`;
  const cookie = response.cookies.find((candidate) => candidate.name === name);
  if (cookie === undefined) {
    throw new Error('the response did not set the session cookie');
  }
  return cookie.value;
}

function problemOf(response: LightMyRequestResponse): { code: string; status: number } {
  expect(response.headers['content-type']).toContain('application/problem+json');
  return response.json<{ code: string; status: number }>();
}

describe('server security contract', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture();
  });

  afterAll(async () => {
    await fixture.app.close();
    await fixture.container.close();
    await fixture.temp.remove();
  });

  async function exchange(slug: string, bearer: string): Promise<LightMyRequestResponse> {
    const minted = await fixture.app.inject({
      method: 'POST',
      url: `/api/v2/ws/${slug}/session/exchange-token`,
      headers: bearerHeaders(bearer),
    });
    expect(minted.statusCode).toBe(200);
    const { exchangeToken } = minted.json<{ exchangeToken: string }>();
    return fixture.app.inject({
      method: 'POST',
      url: `/api/v2/ws/${slug}/session`,
      headers: { host: HOST },
      payload: { token: exchangeToken },
    });
  }

  describe('network surface', () => {
    it('binds to the loopback address and never to a wildcard address', async () => {
      expect(HTTP_BIND_HOST).toBe('127.0.0.1');
      const listening = await listenLocal(fixture.app, 0);
      expect(listening.ok).toBe(true);
      const address = fixture.app.server.address();
      expect(address).not.toBeNull();
      expect(typeof address === 'object' && address !== null ? address.address : '').toBe(
        '127.0.0.1',
      );
      const text = listening.ok ? listening.value : '';
      expect(text).not.toContain('0.0.0.0');
      expect(text).not.toContain('[::]');
    });

    it('refuses a foreign Host header with a problem before any handler runs', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: '/api/v2/ws/ws-oss/health',
        headers: { host: 'evil.example' },
      });
      expect(response.statusCode).toBe(403);
      expect(problemOf(response).code).toBe('forbidden');
      expect(response.json<{ schemaVersion?: string }>().schemaVersion).toBeUndefined();
    });

    it('refuses a foreign Host header on authenticated routes even with a valid bearer', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: { host: 'evil.example', authorization: `Bearer ${fixture.bearerA}` },
      });
      expect(response.statusCode).toBe(403);
    });

    it('refuses a foreign Origin and sends no cross-origin allowance', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: bearerHeaders(fixture.bearerA, { origin: 'http://evil.example' }),
      });
      expect(response.statusCode).toBe(403);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('never answers a preflight request', async () => {
      const response = await fixture.app.inject({
        method: 'OPTIONS',
        url: SCOPED_READ(WORKSPACE_A),
        headers: {
          host: HOST,
          origin: 'http://evil.example',
          'access-control-request-method': 'GET',
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('allows only the same origin and never answers with a wildcard allowance', async () => {
      const requests = [
        { url: SCOPED_READ(WORKSPACE_A), origin: `http://127.0.0.1:${PORT}` },
        { url: SCOPED_READ(WORKSPACE_A), origin: 'http://evil.example' },
        { url: '/api/v2/ws/ws-oss/health', origin: 'http://evil.example' },
        { url: '/api/v2/ws/ws-oss/missing', origin: `http://localhost:${PORT}` },
      ];
      for (const request of requests) {
        const response = await fixture.app.inject({
          method: 'GET',
          url: request.url,
          headers: bearerHeaders(fixture.bearerA, { origin: request.origin }),
        });
        const allowOrigin = response.headers['access-control-allow-origin'];
        expect(allowOrigin).not.toBe('*');
        if (allowOrigin !== undefined) {
          expect(allowOrigin).toBe(request.origin);
        }
        expect(JSON.stringify(response.headers)).not.toContain('"*"');
      }
    });
  });

  describe('sessions and CSRF', () => {
    it('sets an HttpOnly SameSite=Strict cookie on exchange and spends the token once', async () => {
      const minted = await fixture.app.inject({
        method: 'POST',
        url: `/api/v2/ws/${WORKSPACE_A}/session/exchange-token`,
        headers: bearerHeaders(fixture.bearerA),
      });
      const { exchangeToken } = minted.json<{ exchangeToken: string }>();

      const first = await fixture.app.inject({
        method: 'POST',
        url: `/api/v2/ws/${WORKSPACE_A}/session`,
        headers: { host: HOST },
        payload: { token: exchangeToken },
      });
      expect(first.statusCode).toBe(200);
      const setCookie = String(first.headers['set-cookie']);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).not.toMatch(/Domain=/i);

      const reused = await fixture.app.inject({
        method: 'POST',
        url: `/api/v2/ws/${WORKSPACE_A}/session`,
        headers: { host: HOST },
        payload: { token: exchangeToken },
      });
      expect(reused.statusCode).toBe(401);
      expect(problemOf(reused).code).toBe('forbidden');
    });

    it('mints exchange tokens only for bearer callers, never for a cookie session', async () => {
      const session = await exchange(WORKSPACE_A, fixture.bearerA);
      const cookie = cookieValue(session, WORKSPACE_A);
      const response = await fixture.app.inject({
        method: 'POST',
        url: `/api/v2/ws/${WORKSPACE_A}/session/exchange-token`,
        headers: {
          host: HOST,
          [CSRF_HEADER_NAME]: '1',
          cookie: `${SESSION_COOKIE_PREFIX}${WORKSPACE_A}=${cookie}`,
        },
      });
      expect(response.statusCode).toBe(401);
    });

    it('rejects a cookie mutation without the CSRF header and accepts it with the header', async () => {
      const session = await exchange(WORKSPACE_A, fixture.bearerA);
      const cookie = `${SESSION_COOKIE_PREFIX}${WORKSPACE_A}=${cookieValue(session, WORKSPACE_A)}`;

      const read = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: { host: HOST, cookie },
      });
      expect(read.statusCode).toBeLessThan(400);

      const withoutCsrf = await fixture.app.inject({
        method: 'DELETE',
        url: `/api/v2/ws/${WORKSPACE_A}/session`,
        headers: { host: HOST, cookie },
      });
      expect(withoutCsrf.statusCode).toBe(403);
      expect(problemOf(withoutCsrf).code).toBe('forbidden');

      const withCsrf = await fixture.app.inject({
        method: 'DELETE',
        url: `/api/v2/ws/${WORKSPACE_A}/session`,
        headers: { host: HOST, cookie, [CSRF_HEADER_NAME]: '1' },
      });
      expect(withCsrf.statusCode).toBe(204);
    });

    it('does not require the CSRF header for bearer mutations', async () => {
      const response = await fixture.app.inject({
        method: 'POST',
        url: `/api/v2/ws/${WORKSPACE_A}/session/exchange-token`,
        headers: bearerHeaders(fixture.bearerA),
      });
      expect(response.statusCode).toBe(200);
    });

    it('invalidates the cookie on logout', async () => {
      const session = await exchange(WORKSPACE_A, fixture.bearerA);
      const cookie = `${SESSION_COOKIE_PREFIX}${WORKSPACE_A}=${cookieValue(session, WORKSPACE_A)}`;
      const logout = await fixture.app.inject({
        method: 'DELETE',
        url: `/api/v2/ws/${WORKSPACE_A}/session`,
        headers: { host: HOST, cookie, [CSRF_HEADER_NAME]: '1' },
      });
      expect(logout.statusCode).toBe(204);

      const after = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: { host: HOST, cookie },
      });
      expect(after.statusCode).toBe(401);
    });

    it('answers a missing credential with 401 and a Bearer challenge', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: { host: HOST },
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
    });
  });

  describe('workspace scoping', () => {
    it('refuses a credential of workspace A on the routes of workspace B', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_B),
        headers: bearerHeaders(fixture.bearerA),
      });
      expect(response.statusCode).toBe(403);
      expect(problemOf(response).code).toBe('workspace_mismatch');
    });

    it('refuses a cookie session of workspace A on the routes of workspace B', async () => {
      const session = await exchange(WORKSPACE_A, fixture.bearerA);
      const cookie = `${SESSION_COOKIE_PREFIX}${WORKSPACE_A}=${cookieValue(session, WORKSPACE_A)}`;
      const response = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_B),
        headers: { host: HOST, cookie },
      });
      expect(response.statusCode).toBe(403);
      expect(problemOf(response).code).toBe('workspace_mismatch');
    });

    it('serves a workspace route only to the bearer of that workspace', async () => {
      const own = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: bearerHeaders(fixture.bearerA),
      });
      expect(own.statusCode).toBeLessThan(400);

      const foreign = await fixture.app.inject({
        method: 'GET',
        url: SCOPED_READ(WORKSPACE_A),
        headers: bearerHeaders(fixture.bearerB),
      });
      expect(foreign.statusCode).toBe(403);
      expect(problemOf(foreign).code).toBe('workspace_mismatch');
    });

    it('refuses a malformed workspace slug in the path', async () => {
      const response = await fixture.app.inject({
        method: 'GET',
        url: '/api/v2/ws/NOT_A_SLUG/toggles',
        headers: bearerHeaders(fixture.bearerA),
      });
      expect(response.statusCode).toBe(400);
      expect(problemOf(response).code).toBe('validation_failed');
    });
  });

  describe('problem responses', () => {
    const secretShapes = SECRET_PATTERNS.map((pattern) => new RegExp(pattern.regex.source));

    function expectClean(response: LightMyRequestResponse, secrets: readonly string[]): void {
      const text = response.body;
      expect(text).not.toMatch(/\n\s+at\s+\S+/);
      expect(text).not.toContain('node_modules');
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
      for (const shape of secretShapes) {
        expect(shape.test(text)).toBe(false);
      }
      expect(JSON.stringify(response.headers)).not.toContain('stack');
    }

    it('never echo credentials, stack traces or token-like strings', async () => {
      const leakyToken = 'sec_testabcdefghijklmnopqrstuvwxyz0123456789';
      const responses = await Promise.all([
        fixture.app.inject({
          method: 'GET',
          url: SCOPED_READ(WORKSPACE_A),
          headers: { host: HOST, authorization: `Bearer ${leakyToken}` },
        }),
        fixture.app.inject({
          method: 'POST',
          url: `/api/v2/ws/${WORKSPACE_A}/session`,
          headers: { host: HOST },
          payload: { token: leakyToken },
        }),
        fixture.app.inject({
          method: 'POST',
          url: `/api/v2/ws/${WORKSPACE_A}/session`,
          headers: { host: HOST, 'content-type': 'application/json' },
          payload: '{"token": ',
        }),
        fixture.app.inject({
          method: 'GET',
          url: `/api/v2/ws/${WORKSPACE_A}/does-not-exist`,
          headers: bearerHeaders(fixture.bearerA),
        }),
        fixture.app.inject({
          method: 'GET',
          url: `/api/v2/ws/${WORKSPACE_A}/approvals/${leakyToken}`,
          headers: bearerHeaders(fixture.bearerA),
        }),
        fixture.app.inject({
          method: 'GET',
          url: SCOPED_READ(WORKSPACE_B),
          headers: bearerHeaders(fixture.bearerA),
        }),
      ]);
      for (const response of responses) {
        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expectClean(response, [leakyToken, fixture.bearerA, fixture.bearerB]);
      }
    });
  });
});
