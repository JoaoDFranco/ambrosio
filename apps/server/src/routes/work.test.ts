// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';

import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  WORK_ROUTES,
  type ApprovalAction,
  type IntakeRunResponse,
  type PlanResponse,
  type RunResponse,
  type WorkItemResponse,
} from '@ambrosio/schemas';

import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from './route-test-support.js';
import {
  registerWorkRoutes,
  type WorkEventRecord,
  type WorkRouteDeps,
  type WorkStreamKind,
} from './work.js';

const PORT = 8821;
const ISO = '2026-03-28T12:00:00.000Z';
const HASH = `sha256:${'a'.repeat(64)}`;
const OTHER_HASH = `sha256:${'b'.repeat(64)}`;
const STUDIO_ITEM_ID = '018f1234-5678-7890-abcd-ef1234567c01';
const IMPORTED_ITEM_ID = '018f1234-5678-7890-abcd-ef1234567c02';
const INTAKE_ID = '018f1234-5678-7890-abcd-ef1234567c03';
const QUESTION_ID = '018f1234-5678-7890-abcd-ef1234567c04';
const PLAN_ID = '018f1234-5678-7890-abcd-ef1234567c05';
const RUN_ID = '018f1234-5678-7890-abcd-ef1234567c06';
const TOOL_ID = '018f1234-5678-7890-abcd-ef1234567c07';
const REQUEST_ID = '018f1234-5678-7890-abcd-ef1234567c08';

const PREFIXES = ['/api/v2/ws/ws-oss'] as const;

type Fixture = {
  planStatus: PlanResponse['status'];
  planStale: boolean;
  intakeDepth: IntakeRunResponse['depth'];
  intakeItemId: string;
  providerCalls: number;
  readonly sent: { questionId: string; approvalId: string }[];
  readonly started: string[];
  readonly depthChanges: { depth: string; reason?: string }[];
  readonly startedIntake: { depth?: string }[];
  readonly imports: unknown[];
  cancelled: boolean;
  cancelCalls: number;
  readonly events: Record<WorkStreamKind, Map<string, WorkEventRecord[]>>;
  readonly listeners: Map<string, Set<(record: WorkEventRecord) => void>>;
};

function workItem(id: string, origin: WorkItemResponse['origin']): WorkItemResponse {
  return {
    id,
    title: 'Add the export button',
    origin,
    importedVia: origin === 'imported' ? 'key' : null,
    status: 'intake',
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function intakeRun(fixture: Fixture): IntakeRunResponse {
  return {
    id: INTAKE_ID,
    workItemId: fixture.intakeItemId,
    depth: fixture.intakeDepth,
    depthReasons: [],
    budget: { minutes: 30, researchers: 1 },
    spent: { minutes: 0, researchers: 0 },
    dossier: null,
    dossierHash: null,
    stale: false,
    questions: [],
    sources: [],
  };
}

function plan(fixture: Fixture): PlanResponse {
  return {
    id: PLAN_ID,
    plan: {
      planId: 'plan-1',
      workItem: 'DEMO-1',
      profile: 'standard',
      variant: 'default',
      intake: {
        id: INTAKE_ID,
        origin: 'imported',
        depth: 'standard',
        dossierHash: HASH,
        openBlockingQuestions: 0,
        assumptions: [],
      },
      steps: [
        {
          id: 'implement',
          role: 'implementer',
          blueprint: 'implementer@1',
          modelClass: 'fast-coder',
          dependsOn: [],
        },
      ],
      expectedPrs: [],
      prEdges: [],
      policyBundleHash: HASH,
      risks: [],
      questions: [],
      estimate: { minutes: 20, cursorUsage: 'low' },
    },
    planHash: HASH,
    dossierHash: OTHER_HASH,
    intakeRunId: INTAKE_ID,
    stale: fixture.planStale,
    status: fixture.planStatus,
  };
}

function run(fixture: Fixture): RunResponse {
  return {
    id: RUN_ID,
    workItemId: STUDIO_ITEM_ID,
    planId: PLAN_ID,
    workflowKey: 'demo/flow',
    status: fixture.cancelled ? 'cancelled' : 'running',
    runner: 'cursor-cli',
    startedAt: ISO,
    completedAt: null,
    steps: [],
    gates: [],
  };
}

function tool(): {
  id: string;
  server: string;
  tool: string;
  capability: 'read';
  profile: string;
  status: 'suggested';
  decidedAt: null;
  lastSeenAt: string;
} {
  return {
    id: TOOL_ID,
    server: 'docs',
    tool: 'search',
    capability: 'read',
    profile: 'default',
    status: 'suggested',
    decidedAt: null,
    lastSeenAt: ISO,
  };
}

function hasApproval(approvals: FakeApprovals, approvalId: string | undefined): boolean {
  return approvalId !== undefined && approvals.tokens.has(approvalId);
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): WorkRouteDeps {
  const itemFor = (id: string): WorkItemResponse =>
    workItem(id, id === IMPORTED_ITEM_ID ? 'imported' : 'studio');
  return {
    items: {
      create: () => Promise.resolve(ok(workItem(STUDIO_ITEM_ID, 'studio'))),
      list: () => Promise.resolve(ok({ items: [itemFor(STUDIO_ITEM_ID)], nextCursor: null })),
      get: (_ctx, input) => Promise.resolve(ok(itemFor(input.params.id))),
      import: (_ctx, input) => {
        fixture.imports.push(input.body);
        return Promise.resolve(
          ok({
            items: [
              {
                item: workItem(IMPORTED_ITEM_ID, 'imported'),
                disposition: 'created' as const,
                readiness: { definitionOfReady: 'passes' as const, missing: [], blocking: [] },
              },
            ],
          }),
        );
      },
      requestAgent: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: REQUEST_ID,
            agentKey: input.body.agentKey,
            mode: input.body.mode,
            scope: input.body.scope,
            waivedInPlan: false,
          }),
        ),
    },
    intake: {
      start: (_ctx, input) => {
        fixture.startedIntake.push(
          input.body.depth === undefined ? {} : { depth: input.body.depth },
        );
        return Promise.resolve(ok(intakeRun(fixture)));
      },
      get: () => Promise.resolve(ok(intakeRun(fixture))),
      answer: () => Promise.resolve(ok(intakeRun(fixture))),
      sendQuestion: (_ctx, input) => {
        if (!hasApproval(approvals, input.body.approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        fixture.providerCalls += 1;
        fixture.sent.push({
          questionId: input.params.questionId,
          approvalId: input.body.approvalId ?? '',
        });
        return Promise.resolve(
          ok({ questionId: input.params.questionId, operation: { status: 'succeeded' as const } }),
        );
      },
      addSource: () => Promise.resolve(ok(intakeRun(fixture))),
      changeDepth: (_ctx, input) => {
        fixture.depthChanges.push({
          depth: input.body.depth,
          ...(input.body.reason === undefined ? {} : { reason: input.body.reason }),
        });
        fixture.intakeDepth = input.body.depth;
        return Promise.resolve(ok(intakeRun(fixture)));
      },
      confirm: (_ctx, input) =>
        hasApproval(approvals, input.body.approvalId)
          ? Promise.resolve(ok(intakeRun(fixture)))
          : Promise.resolve(err(appError('approval_required', 'approval is required'))),
    },
    tools: {
      list: () => Promise.resolve(ok({ items: [tool()] })),
      discover: () => Promise.resolve(ok({ suggestions: [tool()] })),
      decide: () => Promise.resolve(ok({ ...tool(), status: 'suggested' as const })),
    },
    plans: {
      create: () => Promise.resolve(ok(plan(fixture))),
      get: () => Promise.resolve(ok(plan(fixture))),
      amend: () => Promise.resolve(ok({ plan: plan(fixture), diff: '- a\n+ b' })),
      approve: (_ctx, input) => {
        if (!hasApproval(approvals, input.body.approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        fixture.planStatus = 'approved';
        return Promise.resolve(ok(plan(fixture)));
      },
    },
    runs: {
      start: (_ctx, input) => {
        fixture.started.push(input.body.planId);
        return Promise.resolve(ok(run(fixture)));
      },
      list: () => Promise.resolve(ok({ items: [run(fixture)], nextCursor: null })),
      get: () => Promise.resolve(ok(run(fixture))),
      decideGate: () => Promise.resolve(ok(run(fixture))),
      addNote: () => Promise.resolve(ok(run(fixture))),
      cancel: () => {
        fixture.cancelCalls += 1;
        fixture.cancelled = true;
        return Promise.resolve(ok(run(fixture)));
      },
    },
    events: {
      feed: (ctx, stream, afterId, limit) => {
        const all = (fixture.events[stream.kind].get(stream.id) ?? []).filter(
          () => ctx.workspaceId === 'ws-oss',
        );
        if (afterId === null) {
          return Promise.resolve(ok(all.slice(0, limit)));
        }
        const index = all.findIndex((record) => record.id === afterId);
        if (index === -1) {
          return Promise.resolve(err(appError('not_found', 'event id not found')));
        }
        return Promise.resolve(ok(all.slice(index + 1, index + 1 + limit)));
      },
      subscribe: (_workspaceId, stream, listener) => {
        const key = `${stream.kind}:${stream.id}`;
        const set = fixture.listeners.get(key) ?? new Set();
        set.add(listener);
        fixture.listeners.set(key, set);
        return () => {
          set.delete(listener);
        };
      },
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  approvals: FakeApprovals;
  fixture: Fixture;
}> {
  const fixture = emptyFixture();
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerWorkRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

async function issue(approvals: FakeApprovals, action: ApprovalAction): Promise<string> {
  const issued = await approvals.issue({}, { action, payload: {} });
  if (!issued.ok) {
    throw new Error('approval was not issued');
  }
  return issued.value.id;
}

function post(
  app: Awaited<ReturnType<typeof build>>['app'],
  url: string,
  payload?: object,
  method: 'POST' | 'PATCH' = 'POST',
) {
  return app.inject({
    method,
    url: `/api/v2/ws/ws-oss${url}`,
    headers: authHeaders(PORT),
    ...(payload === undefined ? {} : { payload }),
  });
}

function eventRecord(id: string, type: WorkEventRecord['type']): WorkEventRecord {
  return { id, type, data: { id } };
}

function readSse(path: string, headers: Record<string, string>) {
  let received = '';
  let ended = false;
  const waiters: { needle: string; resolve: () => void }[] = [];
  const endWaiters: (() => void)[] = [];
  const request = http.get({ host: '127.0.0.1', port: PORT, path, headers }, (response) => {
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      received += chunk;
      for (const waiter of [...waiters]) {
        if (received.includes(waiter.needle)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      }
    });
    response.on('end', () => {
      ended = true;
      for (const resolve of endWaiters) {
        resolve();
      }
    });
  });
  request.on('error', () => undefined);
  return {
    text: () => received,
    until: (needle: string): Promise<void> =>
      received.includes(needle)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push({ needle, resolve });
          }),
    closed: (): Promise<void> =>
      ended
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            endWaiters.push(resolve);
          }),
    stop: (): void => {
      request.destroy();
    },
  };
}

describe('work routes', () => {
  it('registers every work table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, WORK_ROUTES, prefix);
    }
    expect(WORK_ROUTES).toHaveLength(27);
    await app.close();
  });

  it('answers each non-stream work route with the expected status', async () => {
    const { app, approvals } = await build();
    const sendApproval = await issue(approvals, 'ticket.comment.create');
    const confirmApproval = await issue(approvals, 'intake.confirm');
    const planApproval = await issue(approvals, 'plan.approve');
    const samples: readonly {
      method: 'GET' | 'POST' | 'PATCH';
      path: string;
      payload?: object;
      status: number;
    }[] = [
      { method: 'POST', path: '/work-items', payload: { title: 'Spike' }, status: 201 },
      { method: 'GET', path: '/work-items', status: 200 },
      { method: 'GET', path: `/work-items/${STUDIO_ITEM_ID}`, status: 200 },
      {
        method: 'POST',
        path: '/work-items/import',
        payload: { keys: ['DEMO-1'] },
        status: 200,
      },
      {
        method: 'POST',
        path: `/work-items/${STUDIO_ITEM_ID}/intake`,
        payload: { depth: 'standard' },
        status: 201,
      },
      { method: 'GET', path: `/intake/${INTAKE_ID}`, status: 200 },
      {
        method: 'POST',
        path: `/intake/${INTAKE_ID}/answers`,
        payload: { answers: [{ questionId: QUESTION_ID, dontKnow: true }] },
        status: 200,
      },
      {
        method: 'POST',
        path: `/intake/${INTAKE_ID}/questions/${QUESTION_ID}/send`,
        payload: { approvalId: sendApproval },
        status: 200,
      },
      {
        method: 'POST',
        path: `/intake/${INTAKE_ID}/sources`,
        payload: { kind: 'link', ref: 'https://example.com/doc' },
        status: 200,
      },
      {
        method: 'POST',
        path: `/intake/${INTAKE_ID}/depth`,
        payload: { depth: 'deep' },
        status: 200,
      },
      {
        method: 'POST',
        path: `/intake/${INTAKE_ID}/confirm`,
        payload: { specHash: HASH, dossierHash: OTHER_HASH, approvalId: confirmApproval },
        status: 200,
      },
      { method: 'GET', path: '/intake-tools', status: 200 },
      { method: 'POST', path: '/intake-tools/discover', status: 200 },
      {
        method: 'POST',
        path: `/intake-tools/${TOOL_ID}/decision`,
        payload: { decision: 'approved' },
        status: 200,
      },
      { method: 'POST', path: `/work-items/${STUDIO_ITEM_ID}/plans`, payload: {}, status: 201 },
      { method: 'GET', path: `/plans/${PLAN_ID}`, status: 200 },
      {
        method: 'PATCH',
        path: `/plans/${PLAN_ID}`,
        payload: { plan: plan(emptyFixture()).plan, reason: 'split the step' },
        status: 200,
      },
      {
        method: 'POST',
        path: `/plans/${PLAN_ID}/approve`,
        payload: { planHash: HASH, approvalId: planApproval },
        status: 200,
      },
      {
        method: 'POST',
        path: `/work-items/${STUDIO_ITEM_ID}/agent-requests`,
        payload: { agentKey: 'demo/reviewer', mode: 'prefer', scope: 'work_item' },
        status: 201,
      },
      {
        method: 'POST',
        path: '/runs',
        payload: { workItemId: STUDIO_ITEM_ID, workflowKey: 'demo/flow', planId: PLAN_ID },
        status: 201,
      },
      { method: 'GET', path: '/runs', status: 200 },
      { method: 'GET', path: `/runs/${RUN_ID}`, status: 200 },
      {
        method: 'POST',
        path: `/runs/${RUN_ID}/gates/gate-1/decision`,
        payload: { decision: 'approved' },
        status: 200,
      },
      {
        method: 'POST',
        path: `/runs/${RUN_ID}/notes`,
        payload: { body: 'Check the retry budget', kind: 'instruction' },
        status: 200,
      },
      {
        method: 'POST',
        path: `/runs/${RUN_ID}/cancel`,
        payload: { reason: 'no longer needed' },
        status: 200,
      },
    ];
    expect(samples).toHaveLength(WORK_ROUTES.filter((entry) => !('sse' in entry)).length);

    for (const sample of samples) {
      const statuses: number[] = [];
      for (const prefix of PREFIXES) {
        const response = await app.inject({
          method: sample.method,
          url: `${prefix}${sample.path}`,
          headers: authHeaders(PORT),
          ...(sample.payload === undefined ? {} : { payload: sample.payload }),
        });
        statuses.push(response.statusCode);
      }
      expect(statuses, `${sample.method} ${sample.path}`).toEqual([sample.status]);
    }
    await app.close();
  });

  it('refuses an import with two selectors or none with a validation error', async () => {
    const { app, fixture } = await build();
    const two = await post(app, '/work-items/import', {
      keys: ['DEMO-1'],
      urls: ['https://example.com/browse/DEMO-1'],
    });
    expect(two.statusCode).toBe(400);
    expect(two.json<{ code: string }>().code).toBe('validation_failed');
    const mixed = await post(app, '/work-items/import', { keys: ['DEMO-1'], parent: 'DEMO-2' });
    expect(mixed.statusCode).toBe(400);
    const none = await post(app, '/work-items/import', {});
    expect(none.statusCode).toBe(400);
    expect(none.json<{ code: string }>().code).toBe('validation_failed');
    expect(fixture.imports).toHaveLength(0);

    for (const body of [
      { urls: ['https://example.com/browse/DEMO-1'] },
      { query: { text: 'status = open' } },
      { parent: 'DEMO-2' },
    ]) {
      expect((await post(app, '/work-items/import', body)).statusCode).toBe(200);
    }
    expect(fixture.imports).toHaveLength(3);
    await app.close();
  });

  it('surfaces the provider-less import refusal unchanged', async () => {
    const harness = await buildModuleHarness(PORT, (scope, approvals) => {
      const fixture = emptyFixture();
      const deps = buildDeps(fixture, approvals);
      registerWorkRoutes(scope, {
        ...deps,
        items: {
          ...deps.items,
          import: () =>
            Promise.resolve(
              err(appError('unsupported_in_none_mode', 'no ticket provider is configured')),
            ),
        },
      });
    });
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/work-items/import',
      headers: authHeaders(PORT),
      payload: { keys: ['DEMO-1'] },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json<{ code: string }>().code).toBe('unsupported_in_none_mode');
    await harness.app.close();
  });

  it('starts intake of an imported item at depth deep and honours an explicit depth', async () => {
    const { app, fixture } = await build();
    const imported = await post(app, `/work-items/${IMPORTED_ITEM_ID}/intake`, {});
    expect(imported.statusCode).toBe(201);
    const studio = await post(app, `/work-items/${STUDIO_ITEM_ID}/intake`, {});
    expect(studio.statusCode).toBe(201);
    const explicit = await post(app, `/work-items/${IMPORTED_ITEM_ID}/intake`, {
      depth: 'standard',
      reason: 'scope fit',
    });
    expect(explicit.statusCode).toBe(201);
    const baseline = await post(app, `/work-items/${IMPORTED_ITEM_ID}/intake`, {
      depth: 'baseline',
      reason: 'quick scan only',
    });
    expect(baseline.statusCode).toBe(201);
    expect(fixture.startedIntake).toEqual([
      { depth: 'deep' },
      {},
      { depth: 'standard' },
      { depth: 'baseline' },
    ]);
    await app.close();
  });

  it('refuses an imported item intake below deep without a reason', async () => {
    const { app } = await build();
    const noReason = await post(app, `/work-items/${IMPORTED_ITEM_ID}/intake`, {
      depth: 'standard',
    });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json<{ code: string }>().code).toBe('validation_failed');
    await app.close();
  });

  it('rejects a depth below baseline and a lowering of an imported item without a reason', async () => {
    const { app, fixture } = await build();
    const below = await post(app, `/intake/${INTAKE_ID}/depth`, { depth: 'minimal' });
    expect(below.statusCode).toBe(400);

    const noReason = await post(app, `/intake/${INTAKE_ID}/depth`, { depth: 'standard' });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json<{ code: string }>().code).toBe('validation_failed');
    const blank = await post(app, `/intake/${INTAKE_ID}/depth`, {
      depth: 'standard',
      reason: '   ',
    });
    expect(blank.statusCode).toBe(400);
    const emptyReason = await post(app, `/intake/${INTAKE_ID}/depth`, {
      depth: 'standard',
      reason: '',
    });
    expect(emptyReason.statusCode).toBe(400);
    expect(fixture.depthChanges).toHaveLength(0);

    const lowered = await post(app, `/intake/${INTAKE_ID}/depth`, {
      depth: 'standard',
      reason: 'I wrote the ticket myself',
    });
    expect(lowered.statusCode).toBe(200);
    expect(fixture.depthChanges).toEqual([
      { depth: 'standard', reason: 'I wrote the ticket myself' },
    ]);

    fixture.intakeItemId = STUDIO_ITEM_ID;
    fixture.intakeDepth = 'deep';
    const studioLowered = await post(app, `/intake/${INTAKE_ID}/depth`, { depth: 'baseline' });
    expect(studioLowered.statusCode).toBe(200);
    await app.close();
  });

  it('refuses sending a question without an approval before any provider call', async () => {
    const { app, approvals, fixture } = await build();
    const missing = await post(app, `/intake/${INTAKE_ID}/questions/${QUESTION_ID}/send`, {});
    expect(missing.statusCode).toBe(409);
    expect(missing.json<{ code: string }>().code).toBe('approval_required');
    const unknown = await post(app, `/intake/${INTAKE_ID}/questions/${QUESTION_ID}/send`, {
      approvalId: '00000000-0000-4000-8000-0000000000ff',
    });
    expect(unknown.statusCode).toBe(409);
    expect(fixture.providerCalls).toBe(0);

    const extraBody = await post(app, `/intake/${INTAKE_ID}/questions/${QUESTION_ID}/send`, {
      text: 'a different question',
      approvalId: await issue(approvals, 'ticket.comment.create'),
    });
    expect(extraBody.statusCode).toBe(400);
    expect(fixture.providerCalls).toBe(0);

    const approvalId = await issue(approvals, 'ticket.comment.create');
    const sent = await post(app, `/intake/${INTAKE_ID}/questions/${QUESTION_ID}/send`, {
      approvalId,
    });
    expect(sent.statusCode).toBe(200);
    expect(fixture.providerCalls).toBe(1);
    expect(fixture.sent).toEqual([{ questionId: QUESTION_ID, approvalId }]);
    await app.close();
  });

  it('needs approvals to confirm intake and to approve a plan', async () => {
    const { app, approvals, fixture } = await build();
    const confirmBody = { specHash: HASH, dossierHash: OTHER_HASH };
    const unconfirmed = await post(app, `/intake/${INTAKE_ID}/confirm`, confirmBody);
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json<{ code: string }>().code).toBe('approval_required');
    const confirmed = await post(app, `/intake/${INTAKE_ID}/confirm`, {
      ...confirmBody,
      approvalId: await issue(approvals, 'intake.confirm'),
    });
    expect(confirmed.statusCode).toBe(200);

    const unapproved = await post(app, `/plans/${PLAN_ID}/approve`, { planHash: HASH });
    expect(unapproved.statusCode).toBe(409);
    expect(unapproved.json<{ code: string }>().code).toBe('approval_required');
    expect(fixture.planStatus).toBe('proposed');
    const approved = await post(app, `/plans/${PLAN_ID}/approve`, {
      planHash: HASH,
      approvalId: await issue(approvals, 'plan.approve'),
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json<{ status: string }>().status).toBe('approved');
    await app.close();
  });

  it('amends a plan with a reason and refuses an amendment without one', async () => {
    const { app } = await build();
    const body = plan(emptyFixture()).plan;
    expect((await post(app, `/plans/${PLAN_ID}`, { plan: body }, 'PATCH')).statusCode).toBe(400);
    const amended = await post(app, `/plans/${PLAN_ID}`, { plan: body, reason: 'x' }, 'PATCH');
    expect(amended.statusCode).toBe(200);
    expect(amended.json<{ diff: string }>().diff).toContain('+ b');
    await app.close();
  });

  it('refuses to start a run from a plan that is not approved or is stale', async () => {
    const { app, fixture } = await build();
    const request = { workItemId: STUDIO_ITEM_ID, workflowKey: 'demo/flow', planId: PLAN_ID };
    for (const status of ['proposed', 'rejected', 'stale', 'superseded'] as const) {
      fixture.planStatus = status;
      const refused = await post(app, '/runs', request);
      expect(refused.statusCode).toBe(412);
      expect(refused.json<{ code: string }>().code).toBe('precondition_failed');
    }
    fixture.planStatus = 'approved';
    fixture.planStale = true;
    expect((await post(app, '/runs', request)).statusCode).toBe(412);
    expect(fixture.started).toHaveLength(0);

    fixture.planStale = false;
    const started = await post(app, '/runs', request);
    expect(started.statusCode).toBe(201);
    expect(fixture.started).toEqual([PLAN_ID]);
    await app.close();
  });

  it('cancels a run idempotently', async () => {
    const { app, fixture } = await build();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await post(app, `/runs/${RUN_ID}/cancel`, { reason: 'no longer needed' });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>().status).toBe('cancelled');
    }
    expect(fixture.cancelCalls).toBe(2);
    expect((await post(app, `/runs/${RUN_ID}/cancel`, {})).statusCode).toBe(400);
    await app.close();
  });

  it('streams run events with the log id, resumes after Last-Event-ID and closes after completion', async () => {
    const { app, fixture } = await build();
    fixture.events.run.set(RUN_ID, [
      eventRecord('e-1', 'run.started'),
      eventRecord('e-2', 'run.step.started'),
      eventRecord('e-3', 'run.step.completed'),
    ]);
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse(`/api/v2/ws/ws-oss/runs/${RUN_ID}/events`, {
      ...authHeaders(PORT),
      'last-event-id': 'e-1',
    });
    await reader.until('id: e-3');
    expect(reader.text()).toContain('event: run.step.started');
    expect(reader.text()).toContain('id: e-2');
    expect(reader.text()).not.toContain('id: e-1\n');

    for (const listener of fixture.listeners.get(`run:${RUN_ID}`) ?? []) {
      listener(eventRecord('e-4', 'run.completed'));
      listener(eventRecord('e-5', 'run.step.started'));
    }
    await reader.until('id: e-4');
    expect(reader.text()).toContain('event: run.completed');
    await reader.closed();
    expect(reader.text()).not.toContain('id: e-5');
    expect(fixture.listeners.get(`run:${RUN_ID}`)?.size ?? 0).toBe(0);
    await app.close();
  });

  it('closes a run stream that replays a terminal event and an unknown resume id is not found', async () => {
    const { app, fixture } = await build();
    fixture.events.run.set(RUN_ID, [
      eventRecord('e-1', 'run.started'),
      eventRecord('e-2', 'run.cancelled'),
      eventRecord('e-3', 'run.step.started'),
    ]);
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse(`/api/v2/ws/ws-oss/runs/${RUN_ID}/events`, authHeaders(PORT));
    await reader.closed();
    expect(reader.text()).toContain('event: run.cancelled');
    expect(reader.text()).not.toContain('id: e-3');

    const unknown = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/runs/${RUN_ID}/events`,
      headers: { ...authHeaders(PORT), 'last-event-id': 'missing' },
    });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });

  it('streams intake events and closes after the intake is confirmed', async () => {
    const { app, fixture } = await build();
    fixture.events.intake.set(INTAKE_ID, [eventRecord('i-1', 'intake.started')]);
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse(`/api/v2/ws/ws-oss/intake/${INTAKE_ID}/events`, authHeaders(PORT));
    await reader.until('id: i-1');
    expect(reader.text()).toContain('event: intake.started');
    for (const listener of fixture.listeners.get(`intake:${INTAKE_ID}`) ?? []) {
      listener(eventRecord('i-2', 'intake.question_asked'));
    }
    await reader.until('id: i-2');
    for (const listener of fixture.listeners.get(`intake:${INTAKE_ID}`) ?? []) {
      listener(eventRecord('i-3', 'intake.confirmed'));
    }
    await reader.until('event: intake.confirmed');
    await reader.closed();
    await app.close();
  });

  it('returns each service refusal unchanged', async () => {
    const harness = await buildModuleHarness(PORT, (scope, approvals) => {
      const deps = buildDeps(emptyFixture(), approvals);
      registerWorkRoutes(scope, {
        ...deps,
        plans: {
          ...deps.plans,
          get: (): Promise<Result<never>> =>
            Promise.resolve(err(appError('not_found', 'plan not found'))),
        },
      });
    });
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/plans/${PLAN_ID}`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ code: string }>().code).toBe('not_found');
    await harness.app.close();
  });
});

function emptyFixture(): Fixture {
  return {
    planStatus: 'proposed',
    planStale: false,
    intakeDepth: 'deep',
    intakeItemId: IMPORTED_ITEM_ID,
    providerCalls: 0,
    sent: [],
    started: [],
    depthChanges: [],
    startedIntake: [],
    imports: [],
    cancelled: false,
    cancelCalls: 0,
    events: { intake: new Map(), run: new Map() },
    listeners: new Map(),
  };
}
