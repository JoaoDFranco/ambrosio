// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { createReadoutV2Runner, emptyMeasurementDeps } from '../../readout/readout-v2-runner.js';
import { EVAL_ROUTES } from '@ambrosio/schemas';

import { requestState } from '../../http/request-scope.js';
import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import {
  registerEvalRoutes,
  type EvalRolePool,
  type EvalRouteDeps,
  type EvalServices,
} from './eval.js';

const PORT = 8825;
const AT = '2026-03-28T12:00:00.000Z';
const TUNING_ID = '018f1234-5678-7890-abcd-ef1234567d01';
const HELD_OUT_ID = '018f1234-5678-7890-abcd-ef1234567d02';
const RUN_ID = '018f1234-5678-7890-abcd-ef1234567d03';
const CANARY = 'amb-canary-018f1234-5678-7890-abcd-ef1234567d99';
const EVAL_POOL: EvalRolePool = { kind: 'eval' };

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function golden(id: string, split: 'tuning' | 'held-out') {
  return {
    id,
    stratum: 'current' as const,
    scope: 'team:alpha',
    asOf: AT,
    split,
    origin: 'verdict' as const,
    question: split === 'held-out' ? 'Held-out question text' : 'Tuning question text',
    goldUnitKeys: ['retry-policy'],
    goldEvidence: [],
    canary: CANARY,
    status: 'confirmed' as const,
    updatedAt: AT,
  };
}

type Fixture = {
  readonly pools: EvalRolePool[];
  owner: boolean;
};

function buildServices(): EvalServices {
  return {
    golden: {
      list: () =>
        Promise.resolve(
          ok({
            items: [golden(TUNING_ID, 'tuning'), golden(HELD_OUT_ID, 'held-out')],
            nextCursor: null,
          }),
        ),
      create: unused,
      confirm: unused,
    },
    runs: {
      baseline: unused,
      start: unused,
      get: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            kind: 'full' as const,
            status: 'completed' as const,
            startedAt: AT,
            completedAt: AT,
            metrics: [
              {
                arm: 'treatment' as const,
                stratum: 'current' as const,
                numerator: 8,
                denominator: 10,
                accuracy: 0.8,
              },
            ],
            failureLabels: [{ label: 'retrieval-miss' as const, count: 2 }],
            continual: { acc: 0.8, bwt: null, fwt: null },
          }),
        ),
    },
    judges: {
      queue: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      label: unused,
      measurements: () => Promise.resolve(ok({ items: [] })),
    },
    calibration: { read: () => Promise.resolve(ok({ flavours: [] })) },
    readout: {
      run: (_ctx, request) =>
        createReadoutV2Runner(
          emptyMeasurementDeps({ now: () => new Date(AT) }, () => Promise.resolve(ok(null))),
        ).run(request.body),
    },
  };
}

function buildDeps(fixture: Fixture): EvalRouteDeps {
  return {
    services: {
      forEvalPool: (pool, workspaceSlug) => {
        fixture.pools.push(pool);
        expect(workspaceSlug).toBe('ws-oss');
        return ok(buildServices());
      },
    },
    owner: { isOwner: () => fixture.owner },
  };
}

async function build() {
  const fixture: Fixture = { pools: [], owner: true };
  const harness = await buildModuleHarness(PORT, (scope) => {
    scope.addHook('preHandler', (request, _reply, done) => {
      const state = requestState(request);
      if (state.workspace !== undefined) {
        Object.assign(state.workspace, { pools: { eval: EVAL_POOL } });
      }
      done();
    });
    registerEvalRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture, sessionManager: harness.sessionManager };
}

describe('eval routes', () => {
  it('registers every eval table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, EVAL_ROUTES, prefix);
    }
    await app.close();
  });

  it('refuses a collab member session with 403 before any service is built', async () => {
    const { app, fixture } = await build();
    fixture.owner = false;
    for (const [method, url] of [
      ['GET', '/api/v2/ws/ws-oss/eval/golden'],
      ['GET', `/api/v2/ws/ws-oss/eval/runs/${RUN_ID}`],
      ['GET', '/api/v2/ws/ws-oss/calibration'],
    ] as const) {
      const response = await app.inject({ method, url, headers: authHeaders(PORT) });
      expect(response.statusCode).toBe(403);
      expect(response.json<{ code: string }>().code).toBe('forbidden');
    }
    expect(fixture.pools).toHaveLength(0);
    await app.close();
  });

  it('refuses a non-owner credential before the eval pool is used', async () => {
    const { app, fixture, sessionManager } = await build();
    fixture.owner = true;
    const runToken = sessionManager.issueRunReadToken({
      slug: 'ws-oss',
      runId: '018f1234-5678-7890-abcd-ef1234567d99',
      ttlSeconds: 300,
    });
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/eval/runs/${RUN_ID}`,
      headers: authHeaders(PORT, runToken),
    });
    expect(response.statusCode).toBe(403);
    expect(fixture.pools).toHaveLength(0);
    await app.close();
  });

  it('builds services from the evaluation pool only', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/eval/runs/${RUN_ID}`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(fixture.pools).toHaveLength(1);
    expect(fixture.pools[0]).toBe(EVAL_POOL);
    await app.close();
  });

  it('returns no held-out question or canary string in a tuning response', async () => {
    const { app } = await build();
    for (const url of [
      '/api/v2/ws/ws-oss/eval/golden',
      '/api/v2/ws/ws-oss/eval/golden?split=tuning',
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: authHeaders(PORT) });
      expect(response.statusCode).toBe(200);
      const text = response.body;
      expect(text).toContain(TUNING_ID);
      expect(text).not.toContain(HELD_OUT_ID);
      expect(text).not.toContain('Held-out question text');
      expect(text).not.toContain(CANARY);
    }
    await app.close();
  });

  it('shows held-out questions only when asked for explicitly, still without canaries', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/eval/golden?split=held-out',
      headers: authHeaders(PORT),
    });
    expect(response.body).toContain(HELD_OUT_ID);
    expect(response.body).not.toContain(CANARY);
    await app.close();
  });

  it('reports metrics with explicit denominators', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/eval/runs/${RUN_ID}`,
      headers: authHeaders(PORT),
    });
    expect(
      response.json<{ metrics: { numerator: number; denominator: number }[] }>().metrics,
    ).toEqual([expect.objectContaining({ numerator: 8, denominator: 10 })]);
    await app.close();
  });

  it('returns the seed demo readout to the owner', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/eval/readout-v2',
      headers: authHeaders(PORT),
      payload: { mode: 'seed_demo' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      mode: string;
      hypotheses: { id: string }[];
      rolloutPhases: unknown[];
    }>();
    expect(body.mode).toBe('seed_demo');
    expect(body.hypotheses).toHaveLength(14);
    expect(body.rolloutPhases).toHaveLength(10);
    await app.close();
  });

  it('reports insufficient data for a live readout with no measurements', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/eval/readout-v2',
      headers: authHeaders(PORT),
      payload: { mode: 'live' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ summary: { verdict: string; pass: number } }>().summary).toMatchObject({
      verdict: 'insufficient_data',
      pass: 0,
    });
    await app.close();
  });

  it('rejects a readout request with an unknown mode', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/eval/readout-v2',
      headers: authHeaders(PORT),
      payload: { mode: 'everything' },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('refuses the readout to a collab member session', async () => {
    const { app, fixture } = await build();
    fixture.owner = false;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/eval/readout-v2',
      headers: authHeaders(PORT),
      payload: { mode: 'seed_demo' },
    });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});
