// SPDX-License-Identifier: Apache-2.0
import { Buffer } from 'node:buffer';

import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import {
  MAX_RESULT_BYTES,
  type Classification,
  type InvokeMcpToolRequest,
  type RoutedProjectBrainEnvelope,
} from '@ambrosio/schemas';

import { createHttpApp, mountWorkspaceRoutes } from '../http/app.js';
import type { RequestCredential } from '../http/request-scope.js';
import { createSessionManager } from '../http/security.js';
import {
  createTestSupervisor,
  prepareWebDist,
  sequentialIds,
  sequentialRandomBytes,
  TestClock,
} from '../http/test-support.js';
import {
  createReadOnlyMcpToolDispatcher,
  type McpCallLogEntry,
  type McpReadScope,
  type McpReadServices,
  type McpRunContext,
} from './mcp-tools.js';

const ctx: UseCaseContext = { actor: 'human', workspaceId: 'acme', requestId: 'req-1' };
const OWNER: RequestCredential = { scope: 'owner' };
const RUN_ID = '018f1234-5678-7890-abcd-ef1234567801';
const OTHER_RUN_ID = '018f1234-5678-7890-abcd-ef1234567802';
const STEP_ID = '018f1234-5678-7890-abcd-ef1234567811';
const SESSION_ID = '018f1234-5678-7890-abcd-ef1234567821';
const FORGED_ID = '018f1234-5678-7890-abcd-ef1234567899';
const QUOTE_HASH = `sha256:${'c'.repeat(64)}`;
const CITATION = { unitKey: 'brain/unit-one', rev: 2, brain: 'team' } as const;
const ENVELOPE = { marker: 'envelope' } as unknown as RoutedProjectBrainEnvelope;

type ServiceCall = { readonly tool: string; readonly scope: McpReadScope; readonly input: unknown };

function candidate(
  sourceId: string,
  classification: Classification,
): {
  readonly span: { sourceId: string; locator: string; quote: string; quoteHash: string };
  readonly classification: Classification;
  readonly citation: typeof CITATION;
} {
  return {
    span: { sourceId, locator: 'p1', quote: `quote of ${sourceId}`, quoteHash: QUOTE_HASH },
    classification,
    citation: CITATION,
  };
}

const OUTPUTS: Readonly<Record<string, unknown>> = {
  check_coverage: { coverage: 0.5, missingConcepts: [], openQuestions: [], citations: [] },
  search: {
    items: [{ unitKey: 'brain/unit-one', rev: 2, score: 1, brain: 'team', tier: 'core' }],
    truncated: false,
    withheld: 0,
    citations: [CITATION],
  },
  get_unit: { block: 'text', tier: 'core', provenance: [], citations: [CITATION] },
  get_evidence: { spans: [candidate('s1', 'internal'), candidate('s2', 'restricted')] },
  get_project_hub: {
    summary: 's',
    activeItems: [],
    mountedBooks: [],
    handoff: 'h',
    citations: [],
  },
  trace_decision: { chain: [], blastRadius: [], precedents: [], citations: [] },
};

type Fixture = {
  readonly dispatcher: ReturnType<typeof createReadOnlyMcpToolDispatcher>;
  readonly serviceCalls: ServiceCall[];
  readonly logs: McpCallLogEntry[];
  readonly recordedSpans: { runId: string; stepId: string; count: number }[];
  readonly overrides: Record<string, unknown>;
  failLog: boolean;
  runContext: McpRunContext | null;
  runContextByRun: Map<string, McpRunContext>;
};

function fixture(): Fixture {
  const serviceCalls: ServiceCall[] = [];
  const logs: McpCallLogEntry[] = [];
  const recordedSpans: Fixture['recordedSpans'] = [];
  const overrides: Record<string, unknown> = {};
  const state = {
    failLog: false,
    runContext: {
      stepId: STEP_ID,
      pinnedWatermark: 41,
      ceiling: 'internal',
      envelope: ENVELOPE,
    } as McpRunContext | null,
    runContextByRun: new Map<string, McpRunContext>(),
  };
  const serve =
    (tool: string) =>
    (_ctx: UseCaseContext, scope: McpReadScope, input: unknown): Promise<Result<unknown>> => {
      serviceCalls.push({ tool, scope, input });
      return Promise.resolve(ok(tool in overrides ? overrides[tool] : OUTPUTS[tool]));
    };
  const services: McpReadServices = {
    checkCoverage: serve('check_coverage'),
    searchUnits: serve('search'),
    getUnit: serve('get_unit'),
    getEvidenceSpans: serve('get_evidence'),
    getHubSummary: serve('get_project_hub'),
    traceDecisionChain: serve('trace_decision'),
  };
  const clock = new TestClock();
  const ids = sequentialIds('call');
  const dispatcher = createReadOnlyMcpToolDispatcher({
    services,
    runs: {
      runContext: (runId) =>
        Promise.resolve(ok(state.runContextByRun.get(runId) ?? state.runContext)),
    },
    workspace: { workspaceCeiling: () => Promise.resolve(ok<Classification>('confidential')) },
    log: {
      record: (_ctx, entry) => {
        if (state.failLog) {
          return Promise.resolve(err(appError('unavailable', 'database down')));
        }
        logs.push(entry);
        return Promise.resolve(ok(undefined));
      },
    },
    citations: {
      recordSpans: (_ctx, step, spans) => {
        recordedSpans.push({ ...step, count: spans.length });
        return Promise.resolve(ok(undefined));
      },
    },
    clock,
    ids,
    hash: hashPayload,
  });
  return {
    dispatcher,
    serviceCalls,
    logs,
    recordedSpans,
    overrides,
    get failLog() {
      return state.failLog;
    },
    set failLog(value: boolean) {
      state.failLog = value;
    },
    get runContext() {
      return state.runContext;
    },
    set runContext(value: McpRunContext | null) {
      state.runContext = value;
    },
    runContextByRun: state.runContextByRun,
  };
}

function call(
  tool: string,
  args: Record<string, unknown>,
  extra: Partial<InvokeMcpToolRequest> = {},
): InvokeMcpToolRequest {
  return { tool, arguments: args, ...extra };
}

const EVIDENCE = { unitKey: 'brain/unit-one' };

describe('read-only MCP tool dispatcher', () => {
  it('denies an unknown tool and logs it before any service call', async () => {
    const f = fixture();
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('sql_query', { sql: 'select 1' }));
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(f.serviceCalls).toEqual([]);
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toMatchObject({ tool: 'sql_query', status: 'denied', resultHash: null });
  });

  it('denies malformed arguments and logs the denial without calling a service', async () => {
    const f = fixture();
    for (const [tool, args] of [
      ['search', { query: '' }],
      ['search', { query: 'q', limit: 21 }],
      ['get_unit', { key: 'k', rev: 0 }],
      ['trace_decision', { key: 'k', direction: 'sideways' }],
      ['check_coverage', { query: 'q', extra: true }],
    ] as const) {
      const result = await f.dispatcher.dispatch(ctx, OWNER, call(tool, args));
      expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    }
    expect(f.serviceCalls).toEqual([]);
    expect(f.logs.map((entry) => entry.status)).toEqual(Array(5).fill('denied'));
  });

  it('returns each tool output for valid owner calls and logs them as ok', async () => {
    const f = fixture();
    const requests: readonly InvokeMcpToolRequest[] = [
      call('check_coverage', { query: 'q' }),
      call('search', { query: 'q' }),
      call('get_unit', { key: 'k' }),
      call('get_project_hub', { projectSlug: 'alpha' }),
      call('trace_decision', { key: 'k', direction: 'upstream' }),
    ];
    for (const request of requests) {
      const result = await f.dispatcher.dispatch(ctx, OWNER, request);
      expect(result.ok).toBe(true);
    }
    expect(f.logs.map((entry) => entry.status)).toEqual(Array(5).fill('ok'));
    for (const entry of f.serviceCalls) {
      expect(entry.scope).toEqual({ watermark: null, ceiling: 'confidential', envelope: null });
    }
  });

  it('refuses the sixth get_evidence call in one session with rate_limited', async () => {
    const f = fixture();
    const request = call('get_evidence', EVIDENCE, { sessionId: SESSION_ID });
    for (let index = 0; index < 5; index += 1) {
      const result = await f.dispatcher.dispatch(ctx, OWNER, request);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect((result.value.result as { budgetRemaining: number }).budgetRemaining).toBe(
          4 - index,
        );
      }
    }
    const sixth = await f.dispatcher.dispatch(ctx, OWNER, request);
    expect(sixth).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    expect(f.serviceCalls).toHaveLength(5);
    expect(f.logs.at(-1)).toMatchObject({ tool: 'get_evidence', status: 'denied' });
    const otherSession = await f.dispatcher.dispatch(
      ctx,
      OWNER,
      call('get_evidence', EVIDENCE, { sessionId: FORGED_ID }),
    );
    expect(otherSession.ok).toBe(true);
  });

  it('requires a session id for owner evidence calls', async () => {
    const f = fixture();
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('get_evidence', EVIDENCE));
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(f.serviceCalls).toEqual([]);
  });

  it('counts get_evidence per run step', async () => {
    const f = fixture();
    const run: RequestCredential = { scope: 'run-read', runId: RUN_ID };
    const otherRun: RequestCredential = { scope: 'run-read', runId: OTHER_RUN_ID };
    f.runContextByRun.set(OTHER_RUN_ID, {
      stepId: FORGED_ID,
      pinnedWatermark: 7,
      ceiling: 'internal',
      envelope: ENVELOPE,
    });
    const request = call('get_evidence', EVIDENCE);
    for (let index = 0; index < 5; index += 1) {
      expect((await f.dispatcher.dispatch(ctx, run, request)).ok).toBe(true);
    }
    expect(await f.dispatcher.dispatch(ctx, run, request)).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
    });
    expect((await f.dispatcher.dispatch(ctx, otherRun, request)).ok).toBe(true);

    f.runContext = {
      stepId: '018f1234-5678-7890-abcd-ef1234567812',
      pinnedWatermark: 41,
      ceiling: 'internal',
      envelope: ENVELOPE,
    };
    expect((await f.dispatcher.dispatch(ctx, run, request)).ok).toBe(true);
  });

  it('withholds restricted and above-ceiling spans and counts them', async () => {
    const f = fixture();
    f.overrides['get_evidence'] = {
      spans: [
        candidate('open', 'internal'),
        candidate('secret', 'restricted'),
        candidate('private', 'confidential'),
      ],
    };
    const run: RequestCredential = { scope: 'run-read', runId: RUN_ID };
    const result = await f.dispatcher.dispatch(ctx, run, call('get_evidence', EVIDENCE));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const output = result.value.result as {
        spans: { sourceId: string }[];
        withheld: number;
        citations: unknown[];
      };
      expect(output.spans.map((span) => span.sourceId)).toEqual(['open']);
      expect(output.withheld).toBe(2);
      expect(output.citations).toEqual([CITATION]);
      expect(JSON.stringify(result.value)).not.toContain('secret');
    }
    expect(f.recordedSpans).toEqual([{ runId: RUN_ID, stepId: STEP_ID, count: 1 }]);
  });

  it('does not return a service result that fails its output schema', async () => {
    const f = fixture();
    f.overrides['search'] = { items: 'not a list' };
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('search', { query: 'q' }));
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(f.logs[0]).toMatchObject({ tool: 'search', status: 'error', resultHash: null });

    f.overrides['get_evidence'] = { spans: [{ span: 'broken' }] };
    const evidence = await f.dispatcher.dispatch(
      ctx,
      OWNER,
      call('get_evidence', EVIDENCE, { sessionId: SESSION_ID }),
    );
    expect(evidence).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('discards the result when the call cannot be recorded', async () => {
    const f = fixture();
    f.failLog = true;
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('get_unit', { key: 'k' }));
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(f.serviceCalls).toHaveLength(1);
    const denied = await f.dispatcher.dispatch(ctx, OWNER, call('nope', {}));
    expect(denied).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('logs hashes of arguments and results rather than their content', async () => {
    const f = fixture();
    const args = { query: 'confidential refund policy' };
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('search', args));
    expect(result.ok).toBe(true);
    const entry = f.logs[0];
    expect(entry?.argsHash).toBe(hashPayload(args));
    expect(entry?.resultHash).toBe(hashPayload(OUTPUTS['search']));
    expect(JSON.stringify(entry)).not.toContain('refund');
    expect(entry).toMatchObject({ runId: null, stepId: null, sessionId: null });
  });

  it('truncates an oversized search result and marks it truncated', async () => {
    const f = fixture();
    const item = { unitKey: 'k'.repeat(400), rev: 1, score: 1, brain: 'team', tier: 'core' };
    const count = Math.ceil(MAX_RESULT_BYTES / 400) + 50;
    f.overrides['search'] = {
      items: Array(count).fill(item),
      truncated: false,
      withheld: 0,
      citations: [],
    };
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('search', { query: 'q' }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const output = result.value.result as { items: unknown[]; truncated: boolean };
      expect(output.truncated).toBe(true);
      expect(result.value.truncated).toBe(true);
      expect(output.items.length).toBeLessThan(count);
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    }
  });

  it('fails closed for an oversized result that cannot be truncated', async () => {
    const f = fixture();
    f.overrides['get_unit'] = {
      block: 'x'.repeat(MAX_RESULT_BYTES + 1),
      tier: 'core',
      provenance: [],
      citations: [],
    };
    const result = await f.dispatcher.dispatch(ctx, OWNER, call('get_unit', { key: 'k' }));
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('binds a run token call to the run, ignoring client-supplied ids, and reads at its pin', async () => {
    const f = fixture();
    const run: RequestCredential = { scope: 'run-read', runId: RUN_ID };
    const result = await f.dispatcher.dispatch(
      ctx,
      run,
      call('search', { query: 'q' }, { runId: FORGED_ID, stepId: FORGED_ID, sessionId: FORGED_ID }),
    );
    expect(result.ok).toBe(true);
    expect(f.serviceCalls[0]?.scope).toEqual({
      watermark: 41,
      ceiling: 'internal',
      envelope: ENVELOPE,
    });
    expect(f.logs[0]).toMatchObject({ runId: RUN_ID, stepId: STEP_ID, sessionId: null });
  });

  it('applies the run ceiling to evidence regardless of the workspace ceiling', async () => {
    const f = fixture();
    f.overrides['get_evidence'] = { spans: [candidate('conf', 'confidential')] };
    const run: RequestCredential = { scope: 'run-read', runId: RUN_ID };
    const bound = await f.dispatcher.dispatch(ctx, run, call('get_evidence', EVIDENCE));
    const owner = await f.dispatcher.dispatch(
      ctx,
      OWNER,
      call('get_evidence', EVIDENCE, { sessionId: SESSION_ID }),
    );
    expect(bound.ok && (bound.value.result as { spans: unknown[] }).spans).toEqual([]);
    expect(owner.ok && (owner.value.result as { spans: unknown[] }).spans).toHaveLength(1);
  });

  it('refuses a run token whose run has no running step', async () => {
    const f = fixture();
    f.runContext = null;
    const run: RequestCredential = { scope: 'run-read', runId: RUN_ID };
    const result = await f.dispatcher.dispatch(ctx, run, call('search', { query: 'q' }));
    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(f.serviceCalls).toEqual([]);
    expect(f.logs[0]).toMatchObject({ status: 'denied', runId: RUN_ID, stepId: null });
  });
});

describe('run token routes', () => {
  async function harness(): Promise<{
    readonly app: FastifyInstance;
    readonly issue: () => string;
    readonly revoke: () => void;
  }> {
    const clock = new TestClock();
    const supervisor = await createTestSupervisor();
    const sessionManager = createSessionManager({
      clock,
      ids: sequentialIds('sess'),
      randomBytes: sequentialRandomBytes(),
      workspaceTokens: { 'ws-oss': 'bearer-token-for-ws-oss-mcp-tests' },
    });
    const app = await createHttpApp({
      port: 8767,
      webDistDir: await prepareWebDist(),
      logger: newRecordingLogger(),
      clock,
      ids: sequentialIds('req'),
      randomBytes: sequentialRandomBytes(),
      actor: 'human',
      supervisor: supervisor.supervisor,
      sessionManager,
      registerRoutes: (instance) => {
        mountWorkspaceRoutes(instance, (scope) => {
          scope.post('/mcp-calls', () => ({ ok: true }));
          scope.get('/toggles', () => ({ ok: true }));
          scope.get('/protected', () => ({ ok: true }));
          scope.post('/approvals', () => ({ ok: true }));
          scope.post('/mutate', () => ({ ok: true }));
        });
      },
    });
    await app.ready();
    return {
      app,
      issue: () =>
        sessionManager.issueRunReadToken({ slug: 'ws-oss', runId: 'run-a', ttlSeconds: 60 }),
      revoke: () => {
        sessionManager.revokeRunTokens('run-a');
      },
    };
  }

  it('accepts a run token on the MCP call and toggle routes only, and refuses it after revocation', async () => {
    const { app, issue, revoke } = await harness();
    const token = issue();
    const send = (method: 'GET' | 'POST', url: string): Promise<{ statusCode: number }> =>
      app.inject({
        method,
        url,
        headers: { host: '127.0.0.1:8767', authorization: `Bearer ${token}` },
        ...(method === 'POST' ? { payload: {} } : {}),
      });

    expect((await send('POST', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(200);
    expect((await send('GET', '/api/v2/ws/ws-oss/toggles')).statusCode).toBe(200);
    expect((await send('GET', '/api/v2/ws/ws-oss/protected')).statusCode).toBe(403);
    expect((await send('POST', '/api/v2/ws/ws-oss/approvals')).statusCode).toBe(403);
    expect((await send('POST', '/api/v2/ws/ws-oss/mutate')).statusCode).toBe(403);
    expect((await send('POST', '/api/v2/ws/ws-oss/toggles')).statusCode).toBe(403);
    expect((await send('GET', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(403);

    revoke();
    expect((await send('POST', '/api/v2/ws/ws-oss/mcp-calls')).statusCode).toBe(401);
    expect((await send('GET', '/api/v2/ws/ws-oss/toggles')).statusCode).toBe(401);
    await app.close();
  });
});
