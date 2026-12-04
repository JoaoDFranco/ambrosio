// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { LOCAL_MODEL_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import { registerModelsLocalRoutes, type ModelsLocalRouteDeps } from './models-local.js';

const PORT = 8826;
const AT = '2026-03-28T12:00:00.000Z';
const HASH = `sha256:${'e'.repeat(64)}`;

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function manifest(job: string) {
  return {
    id: 'adapter-1',
    baseModelId: 'base-model',
    permittedJob: job,
    osiLicense: 'Apache-2.0',
    adapterSha256: HASH,
    trainingSplitCutoffAt: AT,
    provenanceHash: HASH,
    classification: 'confidential' as const,
    registeredBy: 'human_owner' as const,
    registeredAt: AT,
  };
}

function buildDeps(): ModelsLocalRouteDeps {
  return {
    catalogue: { list: () => Promise.resolve(ok({ items: [] })) },
    probes: {
      probe: (_ctx, input) =>
        Promise.resolve(
          ok({
            runtime: input.body.runtime,
            reachable: true,
            ramGb: 16,
            vramGb: null,
            thermal: 'nominal' as const,
            power: 'ac' as const,
          }),
        ),
    },
    cascade: {
      preview: (_ctx, input) =>
        Promise.resolve(
          ok({
            projectSlug: input.body.projectSlug,
            sidecarOrAirgap: input.body.projectSlug.startsWith('sidecar'),
            tiers: ['L0' as const, 'L1' as const, 'L2' as const, 'L3' as const],
          }),
        ),
    },
    lora: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      register: (_ctx, input) => Promise.resolve(ok(manifest(input.body.permittedJob))),
      bakeoff: unused,
    },
  };
}

async function build() {
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerModelsLocalRoutes(scope, buildDeps());
  });
  return harness.app;
}

describe('local model routes', () => {
  it('registers every local model table route on both mounts', async () => {
    const app = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, LOCAL_MODEL_ROUTES, prefix);
    }
    await app.close();
  });

  it('never includes the top tier in a cascade preview of a sidecar project', async () => {
    const app = await build();
    const sidecar = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/models/local/cascade-preview',
      headers: authHeaders(PORT),
      payload: { projectSlug: 'sidecar-review' },
    });
    expect(sidecar.json<{ tiers: string[] }>().tiers).toEqual(['L0', 'L1', 'L2']);
    const regular = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/models/local/cascade-preview',
      headers: authHeaders(PORT),
      payload: { projectSlug: 'regular' },
    });
    expect(regular.json<{ tiers: string[] }>().tiers).toEqual(['L0', 'L1', 'L2', 'L3']);
    await app.close();
  });

  it('probes only literal loopback addresses', async () => {
    const app = await build();
    const probe = (host: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/models/local/probe',
        headers: authHeaders(PORT),
        payload: { runtime: 'ollama', host, port: 11434 },
      });
    expect((await probe('127.0.0.1')).statusCode).toBe(200);
    expect((await probe('::1')).statusCode).toBe(200);
    expect((await probe('localhost')).statusCode).toBe(400);
    expect((await probe('192.168.1.20')).statusCode).toBe(400);
    expect((await probe('example.org')).statusCode).toBe(400);
    await app.close();
  });

  it('registers an adapter for an allowed job and refuses any other with 400', async () => {
    const app = await build();
    const register = (extra: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/models/lora',
        headers: authHeaders(PORT),
        payload: {
          baseModelId: 'base-model',
          permittedJob: 'claim-triplet-extraction',
          corpusKind: 'behaviour',
          osiLicense: 'Apache-2.0',
          adapterSha256: HASH,
          trainingSplitCutoffAt: AT,
          provenanceHash: HASH,
          ...extra,
        },
      });
    expect((await register({})).statusCode).toBe(201);
    expect((await register({ permittedJob: 'answer-questions' })).statusCode).toBe(400);
    expect((await register({ corpusKind: 'domain-facts' })).statusCode).toBe(400);
    expect((await register({ role: 'judge' })).statusCode).toBe(400);
    await app.close();
  });
});
