// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { HOVER_ROUTES, type HoverCodeExplainerPayload } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import { registerCodeHoverRoutes, type CodeHoverRouteDeps } from './code-hover.js';

const PORT = 8825;
const HASH = `sha256:${'f'.repeat(64)}`;
const PROPOSAL_ID = '018f1234-5678-7890-abcd-ef1234567a01';
const PREFIXES = ['/api/v2/ws/ws-oss'] as const;
const KNOWN_START = 120;
const KNOWN_END = 240;

type Fixture = {
  indexLookups: number;
  modelCalls: number;
  readonly questions: string[];
  readonly locked: { cardId: string; baseRev: number; payloadHash: string }[];
  clockMs: number;
  stepMs: number;
};

function payload(durationMs: number): HoverCodeExplainerPayload {
  return {
    repoSlug: 'acme/app',
    filePath: 'src/export.ts',
    blobSha: 'a'.repeat(40),
    astNodeRange: { startLine: 10, startCol: 0, endLine: 14, endCol: 1 },
    symbol: 'exportAll',
    latencyMs: durationMs,
    what: {
      summarySte100: 'Exports every record to a file.',
      signature: 'exportAll(records: Record[]): Promise<void>',
      microExample: 'await exportAll(records);',
      docRefs: [],
    },
    why: {
      governingUnits: [],
      callers: ['runExport'],
      callees: ['writeFile'],
      blastRadiusSummary: 'Two callers.',
    },
    actions: { canSteerPatch: true, canLockAsPreference: true },
  };
}

function buildDeps(fixture: Fixture): CodeHoverRouteDeps {
  return {
    hover: {
      explain: (_ctx, input) => {
        fixture.indexLookups += 1;
        const { startByte, endByte } = input.body.astNodeRange;
        if (startByte !== KNOWN_START || endByte !== KNOWN_END) {
          return Promise.resolve(err(appError('not_found', 'no syntax node covers that range')));
        }
        return Promise.resolve(ok(payload(1.5)));
      },
    },
    followUp: {
      ask: (_ctx, input) => {
        fixture.modelCalls += 1;
        fixture.questions.push(input.body.question);
        return Promise.resolve(
          ok({
            cardId: input.body.cardId,
            answer: 'It stops at the first failure.',
            local: true,
            modelFamily: 'local-a',
          }),
        );
      },
    },
    preferences: {
      lock: (_ctx, input) => {
        fixture.locked.push({
          cardId: input.body.cardId,
          baseRev: input.body.baseRev,
          payloadHash: input.body.payloadHash,
        });
        return Promise.resolve(
          ok({ proposalId: PROPOSAL_ID, status: 'staged' as const, sensorCandidateStaged: true }),
        );
      },
    },
    nowMs: () => {
      fixture.clockMs += fixture.stepMs;
      return fixture.clockMs;
    },
  };
}

async function build() {
  const fixture: Fixture = {
    indexLookups: 0,
    modelCalls: 0,
    questions: [],
    locked: [],
    clockMs: 0,
    stepMs: 2.5,
  };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerCodeHoverRoutes(scope, buildDeps(fixture));
  });
  return { ...harness, fixture };
}

const hoverBody = {
  repoSlug: 'acme/app',
  filePath: 'src/export.ts',
  blobSha: 'a'.repeat(40),
  astNodeRange: { startByte: KNOWN_START, endByte: KNOWN_END },
};

describe('code hover routes', () => {
  it('registers every hover table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, HOVER_ROUTES, prefix);
    }
    await app.close();
  });

  it('answers a hover from the index without any model call and reports the timing', async () => {
    const { app, fixture } = await build();
    for (const prefix of PREFIXES) {
      const response = await app.inject({
        method: 'POST',
        url: `${prefix}/code/hover-explain`,
        headers: authHeaders(PORT),
        payload: hoverBody,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<HoverCodeExplainerPayload>().symbol).toBe('exportAll');
      expect(response.headers['server-timing']).toBe('index;dur=2.5');
    }
    expect(fixture.indexLookups).toBe(1);
    expect(fixture.modelCalls).toBe(0);
    await app.close();
  });

  it('answers not_found for an unknown range and still sets the timing header', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/code/hover-explain',
      headers: authHeaders(PORT),
      payload: { ...hoverBody, astNodeRange: { startByte: 1, endByte: 2 } },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ code: string }>().code).toBe('not_found');
    expect(response.headers['server-timing']).toMatch(/^index;dur=\d+(\.\d)?$/);
    expect(fixture.modelCalls).toBe(0);
    await app.close();
  });

  it('rejects a hover request with a path outside the repository or a negative range', async () => {
    const { app, fixture } = await build();
    for (const body of [
      { ...hoverBody, filePath: '../etc/passwd' },
      { ...hoverBody, filePath: '/etc/passwd' },
      { ...hoverBody, astNodeRange: { startByte: -1, endByte: 4 } },
      { ...hoverBody, astNodeRange: { startByte: 1 } },
      { ...hoverBody, extra: true },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/code/hover-explain',
        headers: authHeaders(PORT),
        payload: body,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(fixture.indexLookups).toBe(0);
    await app.close();
  });

  it('keeps hover latency under 35 ms at the 95th percentile on the fake index', async () => {
    const { app, fixture } = await build();
    fixture.stepMs = 0;
    const durations: number[] = [];
    for (let call = 0; call < 200; call += 1) {
      const started = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/code/hover-explain',
        headers: authHeaders(PORT),
        payload: hoverBody,
      });
      durations.push(performance.now() - started);
      expect(response.statusCode).toBe(200);
    }
    durations.sort((left, right) => left - right);
    const p95 = durations[Math.floor(durations.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
    expect(p95).toBeLessThan(35);
    expect(fixture.modelCalls).toBe(0);
    await app.close();
  });

  it('calls a model only for an explicit follow-up question', async () => {
    const { app, fixture } = await build();
    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/code/hover-explain',
      headers: authHeaders(PORT),
      payload: hoverBody,
    });
    expect(fixture.modelCalls).toBe(0);
    const followUp = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/code/hover-explain/follow-up',
      headers: authHeaders(PORT),
      payload: { cardId: 'card-1', question: 'What happens when a write fails?' },
    });
    expect(followUp.statusCode).toBe(200);
    expect(followUp.json<{ local: boolean }>().local).toBe(true);
    expect(fixture.modelCalls).toBe(1);
    expect(fixture.questions).toEqual(['What happens when a write fails?']);

    for (const body of [
      { cardId: 'card-1', question: '' },
      { cardId: 'card-1', question: 'x'.repeat(1001) },
      { question: 'no card' },
    ]) {
      const refused = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/code/hover-explain/follow-up',
        headers: authHeaders(PORT),
        payload: body,
      });
      expect(refused.statusCode).toBe(400);
    }
    expect(fixture.modelCalls).toBe(1);
    await app.close();
  });

  it('stages a preference lock bound to the base revision and payload hash without a model call', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/code/hover-explain/lock-preference',
      headers: authHeaders(PORT),
      payload: { cardId: 'card-1', baseRev: 3, payloadHash: HASH },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      proposalId: PROPOSAL_ID,
      status: 'staged',
      sensorCandidateStaged: true,
    });
    expect(fixture.locked).toEqual([{ cardId: 'card-1', baseRev: 3, payloadHash: HASH }]);
    expect(fixture.modelCalls).toBe(0);

    const unbound = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/code/hover-explain/lock-preference',
      headers: authHeaders(PORT),
      payload: { cardId: 'card-1' },
    });
    expect(unbound.statusCode).toBe(400);
    expect(fixture.locked).toHaveLength(1);
    await app.close();
  });
});
