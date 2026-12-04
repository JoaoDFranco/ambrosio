// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { PACKS_ROUTES } from '@ambrosio/schemas';

import { registerPacksRoutes, type PacksRouteDeps } from './packs.js';
import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness } from './route-test-support.js';

const PORT = 8801;
const MOUNTS = ['/api/v2/ws/ws-oss'] as const;
const HASH = `sha256:${'a'.repeat(64)}`;
const BUNDLE = { bundleHash: HASH, rules: ['no-secrets'], brainlifts: [], conventions: [] };

type Calls = { bundleKeys: string[]; installs: number };

function fakeDeps(calls: Calls): PacksRouteDeps {
  return {
    packs: {
      list: () => Promise.resolve(ok({ items: [] })),
      install: (_ctx, input) => {
        calls.installs += 1;
        if (input.body.source.ref === 'overrides-locked') {
          return Promise.resolve(err(appError('forbidden', 'The pack overrides a locked key')));
        }
        return Promise.resolve(
          ok({
            id: 'acme-pack',
            version: '1.0.0',
            layer: 'org' as const,
            hash: HASH,
            installedAt: '2026-03-28T12:00:00.000Z',
          }),
        );
      },
      trust: () => Promise.resolve(err(appError('not_found', 'pack not found'))),
      lint: () => Promise.resolve(ok({ ok: true, issues: [] })),
    },
    policies: {
      getBundle: (_ctx, key) => {
        calls.bundleKeys.push(key);
        return Promise.resolve(
          key === 'security' ? ok(BUNDLE) : err(appError('not_found', 'bundle not installed')),
        );
      },
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  calls: Calls;
}> {
  const calls: Calls = { bundleKeys: [], installs: 0 };
  const { app } = await buildModuleHarness(PORT, (scope) => {
    registerPacksRoutes(scope, fakeDeps(calls));
  });
  return { app, calls };
}

describe('packs routes', () => {
  it('registers every packs table route on the workspace mount', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, PACKS_ROUTES, prefix);
    }
    expect(PACKS_ROUTES).toHaveLength(5);
    await app.close();
  });

  it('returns the service code unchanged when a pack overrides a locked key', async () => {
    const { app } = await build();
    for (const mount of MOUNTS) {
      const response = await app.inject({
        method: 'POST',
        url: `${mount}/packs/import`,
        headers: authHeaders(PORT),
        payload: { source: { kind: 'path', ref: 'overrides-locked' } },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json<{ code: string }>().code).toBe('forbidden');
    }
    await app.close();
  });

  it('answers 201 with the installed pack and rejects an unknown body field', async () => {
    const { app, calls } = await build();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packs/import',
      headers: authHeaders(PORT),
      payload: { source: { kind: 'path', ref: 'packs/acme' } },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<{ id: string }>().id).toBe('acme-pack');
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packs/import',
      headers: authHeaders(PORT),
      payload: { source: { kind: 'path', ref: 'packs/acme' }, force: true },
    });
    expect(rejected.statusCode).toBe(400);
    expect(calls.installs).toBe(1);
    await app.close();
  });

  it('returns the policy bundle with its content hash unchanged', async () => {
    const { app, calls } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/policies/bundles/security',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ bundleHash: string }>().bundleHash).toBe(HASH);
    expect(calls.bundleKeys).toEqual(['security']);
    await app.close();
  });

  it('answers 404 not_found for an unknown policy bundle key', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/policies/bundles/unknown',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ code: string }>().code).toBe('not_found');
    await app.close();
  });
});
