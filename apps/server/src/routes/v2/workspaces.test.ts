// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import { appError, err, ok } from '@ambrosio/kernel';
import { CSRF_HEADER_NAME } from '@ambrosio/schemas';

import { createHttpApp, mountWorkspaceRoutes } from '../../http/app.js';
import {
  createSessionManager,
  sessionCookieName,
  type SessionManager,
} from '../../http/security.js';
import {
  createTestSupervisor,
  prepareWebDist,
  sequentialIds,
  sequentialRandomBytes,
  TestClock,
  type TestSupervisor,
} from '../../http/test-support.js';
import { registerWorkspaceRoutes, type WorkspaceRoutesDeps } from './workspaces.js';

const PORT = 8773;
const HOST = `127.0.0.1:${PORT}`;
const OSS_TOKEN = 'bearer-token-for-ws-oss-workspace-tests';
const CLIENT_TOKEN = 'bearer-token-for-ws-client-workspace-tests';
const LATE_TOKEN = 'bearer-token-for-ws-late-workspace-tests';

type Harness = {
  readonly app: FastifyInstance;
  readonly sessionManager: SessionManager;
  readonly testSupervisor: TestSupervisor;
};

async function buildHarness(
  overrides: Partial<Pick<WorkspaceRoutesDeps, 'checkSchemaVersion' | 'realpath'>> = {},
): Promise<Harness> {
  const clock = new TestClock();
  const testSupervisor = await createTestSupervisor(['ws-oss', 'ws-client']);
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
    registerRoutes: (instance) => {
      mountWorkspaceRoutes(instance, (scope) => {
        scope.get('/protected', () => ({ ok: true }));
      });
      registerWorkspaceRoutes(instance, {
        supervisor: testSupervisor.supervisor,
        sessionManager,
        countRepos: (slug) => Promise.resolve(ok(slug === 'ws-oss' ? 2 : 0)),
        checkSchemaVersion: () => Promise.resolve(ok({ version: '001' })),
        provisionSessionToken: () => Promise.resolve(ok(LATE_TOKEN)),
        realpath: (value) => Promise.resolve(ok(value)),
        ...overrides,
      });
    },
  });
  await app.ready();
  return { app, sessionManager, testSupervisor };
}

function bearer(token: string): Record<string, string> {
  return { host: HOST, authorization: `Bearer ${token}` };
}

describe('supervisor workspace routes', () => {
  it('lists workspaces without database urls or keychain values', async () => {
    const { app } = await buildHarness();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: Array<Record<string, unknown>> }>();
    expect(body.items).toEqual([
      { slug: 'ws-oss', displayName: 'ws-oss', isDefault: true, state: 'hibernated', repoCount: 2 },
      {
        slug: 'ws-client',
        displayName: 'ws-client',
        isDefault: false,
        state: 'hibernated',
        repoCount: 0,
      },
    ]);
    expect(response.body).not.toMatch(/database|keychain|ambrosio_ws_/i);
    await app.close();
  });

  it('lets a non-default workspace session read but not register', async () => {
    const { app } = await buildHarness();
    const read = await app.inject({
      method: 'GET',
      url: '/api/v2/workspaces/ws-oss',
      headers: bearer(CLIENT_TOKEN),
    });
    expect(read.statusCode).toBe(200);
    const register = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(CLIENT_TOKEN),
      payload: { slug: 'ws-late' },
    });
    expect(register.statusCode).toBe(403);
    expect(register.json()).toMatchObject({ code: 'forbidden' });
    await app.close();
  });

  it('answers 404 for an unprovisioned slug and 409 for an already registered slug', async () => {
    const { app } = await buildHarness();
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
      payload: { slug: 'ws-missing' },
    });
    expect(missing.statusCode).toBe(404);
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
      payload: { slug: 'ws-client' },
    });
    expect(duplicate.statusCode).toBe(409);
    await app.close();
  });

  it('registers a provisioned workspace so its bearer works without a restart', async () => {
    const { app, testSupervisor } = await buildHarness();
    const created = await testSupervisor.supervisor.init({ slug: 'ws-late', displayName: 'Late' });
    expect(created.ok).toBe(true);
    const before = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-late/protected',
      headers: bearer(LATE_TOKEN),
    });
    expect(before.statusCode).toBe(401);

    const registered = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
      payload: { slug: 'ws-late' },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json()).toMatchObject({ slug: 'ws-late', isDefault: false });

    const after = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-late/protected',
      headers: bearer(LATE_TOKEN),
    });
    expect(after.statusCode).toBe(200);
    await app.close();
  });

  it('answers 409 when the workspace root resolves to another registered workspace root', async () => {
    const { app, testSupervisor } = await buildHarness({
      realpath: (value) =>
        Promise.resolve(
          ok(
            value.includes('ws-late')
              ? '/shared/root'
              : value.includes('ws-client')
                ? '/shared/root'
                : value,
          ),
        ),
    });
    await testSupervisor.supervisor.init({ slug: 'ws-late', displayName: 'Late' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
      payload: { slug: 'ws-late' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'conflict' });
    await app.close();
  });

  it('answers 412 when the workspace schema version differs', async () => {
    const { app, testSupervisor } = await buildHarness({
      checkSchemaVersion: () => Promise.resolve(err(appError('schema_mismatch', 'old schema'))),
    });
    await testSupervisor.supervisor.init({ slug: 'ws-late', displayName: 'Late' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces',
      headers: bearer(OSS_TOKEN),
      payload: { slug: 'ws-late' },
    });
    expect(response.statusCode).toBe(412);
    expect(response.json()).toMatchObject({ code: 'precondition_failed' });
    await app.close();
  });

  it('updates the display name and pinned git email', async () => {
    const { app, testSupervisor } = await buildHarness();
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v2/workspaces/ws-client',
      headers: bearer(OSS_TOKEN),
      payload: { displayName: 'Client', gitEmail: 'dev@example.com' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ slug: 'ws-client', displayName: 'Client' });
    const entry = await testSupervisor.supervisor.get('ws-client');
    expect(entry.ok && entry.value.gitIdentity?.email).toBe('dev@example.com');
    await app.close();
  });

  it('hibernates an active workspace', async () => {
    const { app, testSupervisor } = await buildHarness();
    await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-client/protected',
      headers: bearer(CLIENT_TOKEN),
    });
    expect(testSupervisor.supervisor.isActive('ws-client')).toBe(true);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces/ws-client/hibernate',
      headers: bearer(OSS_TOKEN),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: 'hibernated' });
    await app.close();
  });
});

describe('default workspace mutations', () => {
  it('refuses a run-read token and a non-default bearer, accepts the default bearer and cookie with CSRF', async () => {
    const { app, sessionManager } = await buildHarness();
    const runToken = sessionManager.issueRunReadToken({
      slug: 'ws-oss',
      runId: 'run-a',
      ttlSeconds: 60,
    });
    const url = '/api/v2/workspaces/ws-oss/default';

    const runRead = await app.inject({ method: 'POST', url, headers: bearer(runToken) });
    expect(runRead.statusCode).toBe(403);

    const nonDefault = await app.inject({ method: 'POST', url, headers: bearer(CLIENT_TOKEN) });
    expect(nonDefault.statusCode).toBe(403);

    const exchanged = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    const cookie = `${sessionCookieName('ws-oss')}=${exchanged.ok ? exchanged.value.sessionId : ''}`;
    const noCsrf = await app.inject({ method: 'POST', url, headers: { host: HOST, cookie } });
    expect(noCsrf.statusCode).toBe(403);
    const withCsrf = await app.inject({
      method: 'POST',
      url,
      headers: { host: HOST, cookie, [CSRF_HEADER_NAME]: 'csrf-value' },
    });
    expect(withCsrf.statusCode).toBe(200);

    const ownerBearer = await app.inject({ method: 'POST', url, headers: bearer(OSS_TOKEN) });
    expect(ownerBearer.statusCode).toBe(200);
    await app.close();
  });

  it('wakes a hibernated workspace, moves isDefault and refuses the former default token on the default mutation', async () => {
    const { app, testSupervisor } = await buildHarness();
    expect(testSupervisor.supervisor.isActive('ws-client')).toBe(false);
    const moved = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces/ws-client/default',
      headers: bearer(OSS_TOKEN),
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ slug: 'ws-client', isDefault: true, state: 'active' });

    const list = await app.inject({
      method: 'GET',
      url: '/api/v2/workspaces',
      headers: bearer(CLIENT_TOKEN),
    });
    const items = list.json<{ items: Array<{ slug: string; isDefault: boolean }> }>().items;
    expect(items.find((item) => item.slug === 'ws-oss')?.isDefault).toBe(false);

    const stillOwnWorkspace = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(OSS_TOKEN),
    });
    expect(stillOwnWorkspace.statusCode).toBe(200);

    const otherWorkspaceToken = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/protected',
      headers: bearer(CLIENT_TOKEN),
    });
    expect(otherWorkspaceToken.statusCode).toBe(403);
    expect(otherWorkspaceToken.json()).toMatchObject({ code: 'workspace_mismatch' });

    const oldMutation = await app.inject({
      method: 'POST',
      url: '/api/v2/workspaces/ws-oss/default',
      headers: bearer(OSS_TOKEN),
    });
    expect(oldMutation.statusCode).toBe(403);
    await app.close();
  });

  it('answers 401 without a credential', async () => {
    const { app } = await buildHarness();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/workspaces',
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});
