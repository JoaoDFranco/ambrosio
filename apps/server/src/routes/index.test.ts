// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildContainer, type Container } from '../container.js';
import { createHttpApp } from '../http/app.js';
import { prepareWebDist } from '../http/test-support.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type TempHome,
} from '../test-support/server-fakes.js';

import { ROUTE_MODULES, registerAllRoutes } from './index.js';

const PORT = 4317;

const V1_MODULES = [
  'session',
  'platform',
  'platform-ops',
  'packs',
  'tickets',
  'blueprints',
  'knowledge',
  'work',
  'reviews',
  'learning',
];

const V2_MODULES = [
  'truth',
  'dream',
  'library',
  'harness',
  'egm',
  'cockpit-and-debate',
  'code-hover',
  'projects',
  'federation',
  'admission-and-outbox',
  'transfer-books',
  'collab',
  'eval',
  'models-local',
  'signals',
];

describe('ROUTE_MODULES', () => {
  it('lists every route module exactly once', () => {
    const ids = ROUTE_MODULES.map((module) => module.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...V1_MODULES, ...V2_MODULES, 'workspaces'].sort());
  });

  it('scopes only the workspace registry to the supervisor', () => {
    const supervisorScoped = ROUTE_MODULES.filter((module) => module.scope === 'supervisor');
    expect(supervisorScoped.map((module) => module.id)).toEqual(['workspaces']);
  });
});

describe('registerAllRoutes', () => {
  let temp: TempHome;
  let container: Container;
  let app: FastifyInstance;
  let token: string;

  async function buildApp(register: (instance: FastifyInstance) => void): Promise<FastifyInstance> {
    const instance = await createHttpApp({
      port: PORT,
      webDistDir: await prepareWebDist(),
      logger: container.logger,
      clock: container.slots.clock,
      ids: container.ids,
      randomBytes: container.slots.randomBytes,
      actor: container.actor,
      supervisor: container.supervisor,
      sessionManager: container.sessionManager,
      registerRoutes: register,
    });
    await instance.ready();
    return instance;
  }

  beforeEach(async () => {
    temp = await createTempHome();
    const config = await loadTestConfig(temp.home);
    const fakes = createServerFakes();
    await registerTestWorkspaces(fakes.files, temp.home, ['acme-core']);
    const built = await buildContainer(config, fakes.overrides);
    if (!built.ok) {
      throw new Error(`the container did not build: ${built.error.message}`);
    }
    container = built.value;
    const provisioned = await container.session.provisionSessionToken('acme-core');
    if (!provisioned.ok) {
      throw new Error('the session token was not provisioned');
    }
    token = provisioned.value;
    app = await buildApp((instance) => {
      registerAllRoutes(instance, container);
    });
  });

  afterEach(async () => {
    await app.close();
    await container.close();
    await temp.remove();
  });

  it('mounts workspace modules under the workspace prefix', () => {
    const routes = app.printRoutes({ commonPrefix: false });
    expect(routes).toContain('/api/v2/ws/:wsSlug/');
    expect(routes).toContain('approvals');
  });

  it('mounts the workspace registry under the v2 root only', () => {
    expect(app.hasRoute({ method: 'POST', url: '/api/v2/workspaces' })).toBe(true);
    expect(app.hasRoute({ method: 'POST', url: '/api/v2/ws/ws-oss/workspaces' })).toBe(false);
    expect(app.hasRoute({ method: 'POST', url: '/api/v2/ws/:wsSlug/workspaces' })).toBe(false);
  });

  it('refuses to register the routes twice on one application', async () => {
    const second = await createHttpApp({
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
        expect(() => registerAllRoutes(instance, container)).toThrow(
          'Routes are already registered on this application',
        );
      },
    });
    await second.close();
  });

  it('answers a module whose adapters are not connected with an unavailable problem', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/acme-core/work-items',
      headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ code: 'unavailable' });
  });

  it('reports an idle Dream state from the recorded runs of the workspace', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/acme-core/dream/status',
      headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ state: 'idle', stage: null, cursor: null, leaseEpoch: 0 });
  });

  it('lists Dream runs from the dream pool under the brain workspace id', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/acme-core/dream/runs',
      headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], nextCursor: null });
  });

  it('lets the owner reach the evaluation routes and answers unavailable until their adapters exist', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/acme-core/eval/golden',
      headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'unavailable' });
  });

  it('looks a SQL question up in the workspace history instead of answering unavailable', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/acme-core/sql/0191a2b3-0000-7000-8000-0000000000cc',
      headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'not_found' });
  });

  it('rejects an unauthenticated request before any module runs', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/workspaces',
      headers: { host: `127.0.0.1:${PORT}` },
    });
    expect(response.statusCode).toBe(401);
  });
});
