// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, SESSION_ROUTES } from '@ambrosio/schemas';

import { sessionCookieName } from '../http/security.js';
import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildRouteHarness, CLIENT_TOKEN, OSS_TOKEN } from './route-test-support.js';

const PORT = 8780;
const HOST = `127.0.0.1:${PORT}`;

describe('session routes', () => {
  it('registers every session table route on the workspace mount', async () => {
    const { app } = await buildRouteHarness(PORT);
    assertTableCoverage(app, SESSION_ROUTES, '/api/v2/ws/:wsSlug');
    await app.close();
  });

  it('sets an HttpOnly SameSite=Strict cookie on exchange and refuses a reused token', async () => {
    const { app, sessionManager } = await buildRouteHarness(PORT);
    const token = sessionManager.mintExchangeToken('ws-oss').token;

    const first = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(first.statusCode).toBe(200);
    const cookie = String(first.headers['set-cookie']);
    expect(cookie).toContain(`${sessionCookieName('ws-oss')}=`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    expect(first.json<{ actor: string }>().actor).toBe('human');

    const second = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(second.statusCode).toBe(401);
    expect(second.headers['content-type']).toContain('application/problem+json');
    expect(second.json<{ code: string }>().code).toBe('forbidden');
    expect(second.headers['set-cookie']).toBeUndefined();
    await app.close();
  });

  it('answers the default workspace alias and refuses a token minted for another workspace', async () => {
    const { app, sessionManager } = await buildRouteHarness(PORT);
    const aliasToken = sessionManager.mintExchangeToken('ws-oss').token;
    const alias = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: aliasToken },
    });
    expect(alias.statusCode).toBe(200);

    const otherToken = sessionManager.mintExchangeToken('ws-client').token;
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token: otherToken },
    });
    expect(mismatch.statusCode).toBe(403);
    expect(mismatch.json<{ code: string }>().code).toBe('workspace_mismatch');
    expect(mismatch.headers['set-cookie']).toBeUndefined();
    await app.close();
  });

  it('re-mints the exchange file after a token is spent', async () => {
    const { app, sessionManager, exchangeFileWrites } = await buildRouteHarness(PORT);
    const token = sessionManager.mintExchangeToken('ws-oss').token;
    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(exchangeFileWrites).toEqual(['ws-oss']);

    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    expect(exchangeFileWrites).toEqual(['ws-oss']);
    await app.close();
  });

  it('serves a public health report without secrets or a session', async () => {
    const { app } = await buildRouteHarness(PORT);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/health',
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; schemaVersion: string; checks: unknown[] }>();
    expect(body.status).toBe('ok');
    expect(body.schemaVersion).toBe('V100');
    expect(body.checks).toHaveLength(1);
    expect(response.body).not.toContain(OSS_TOKEN);
    expect(response.body).not.toContain(CLIENT_TOKEN);
    expect(response.body).not.toContain('postgres://');
    await app.close();
  });

  it('requires a session for other routes', async () => {
    const { app } = await buildRouteHarness(PORT);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/toggles',
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await app.close();
  });

  it('revokes the session and clears the cookie on logout', async () => {
    const { app, sessionManager } = await buildRouteHarness(PORT);
    const token = sessionManager.mintExchangeToken('ws-oss').token;
    const exchanged = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST },
      payload: { token },
    });
    const cookieValue = String(exchanged.headers['set-cookie']).split(';')[0] ?? '';

    const withoutCsrf = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST, cookie: cookieValue },
    });
    expect(withoutCsrf.statusCode).toBe(403);

    const loggedOut = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/session',
      headers: { host: HOST, cookie: cookieValue, [CSRF_HEADER_NAME]: '1' },
    });
    expect(loggedOut.statusCode).toBe(204);
    expect(String(loggedOut.headers['set-cookie'])).toContain(`${sessionCookieName('ws-oss')}=;`);

    const after = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/toggles',
      headers: { host: HOST, cookie: cookieValue },
    });
    expect(after.statusCode).toBe(401);

    const bearer = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/toggles',
      headers: authHeaders(PORT),
    });
    expect(bearer.statusCode).toBe(200);
    await app.close();
  });
});
