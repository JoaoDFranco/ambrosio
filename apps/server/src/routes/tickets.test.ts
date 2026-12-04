// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { ApprovalAction, AgentEvent, TicketIssue } from '@ambrosio/schemas';
import { TICKETS_ROUTES, TICKETS_V2_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from './route-test-support.js';
import { registerTicketsRoutes, type TicketsRouteDeps } from './tickets.js';

const PORT = 8802;
const DRAFT_ID = '018f1234-5678-7890-abcd-ef1234567801';
const HASH = `sha256:${'a'.repeat(64)}`;
const OTHER_HASH = `sha256:${'b'.repeat(64)}`;
const NOW = '2026-03-28T12:00:00.000Z';

type Fixture = {
  publishCalls: number;
  searches: unknown[];
  consumed: Set<string>;
  writesOn: boolean;
  providerId: string;
  interview: AgentEvent[];
  unknownOutcome: boolean;
};

const ISSUE: TicketIssue = {
  provider: 'local_md',
  externalId: '1',
  externalKey: 'DEMO-1',
  url: null,
  kind: 'task',
  title: 'First',
  statusCategory: 'todo',
  providerStatus: 'open',
  parentKey: null,
  labels: [],
  assignee: null,
  iteration: null,
  renderedBodyMd: '',
  updatedAt: NOW,
  providerMeta: {},
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): TicketsRouteDeps {
  return {
    studio: {
      flavours: () => Promise.resolve(ok({ items: [] })),
      createDraft: unused,
      listDrafts: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      getDraft: unused,
      interview: async function* () {
        await Promise.resolve();
        for (const event of fixture.interview) {
          yield event;
        }
      },
      validate: unused,
      preview: unused,
      publish: (_ctx, input) => {
        if (fixture.providerId === 'none') {
          return Promise.resolve(err(appError('unsupported_in_none_mode', 'no provider')));
        }
        if (!fixture.writesOn) {
          return Promise.resolve(err(appError('toggle_off', 'ticket writes are off')));
        }
        const approvalId = input.body.approvalId;
        if (approvalId === undefined) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        const token = approvals.tokens.get(approvalId);
        if (token === undefined) {
          return Promise.resolve(err(appError('approval_required', 'unknown approval')));
        }
        if (fixture.consumed.has(approvalId)) {
          return Promise.resolve(err(appError('approval_used', 'approval already used')));
        }
        if (token.view.payloadHash !== input.body.payloadHash) {
          return Promise.resolve(err(appError('approval_invalid', 'hash does not match')));
        }
        fixture.publishCalls += 1;
        if (fixture.unknownOutcome) {
          return Promise.resolve(err(appError('unknown_outcome', 'the provider did not answer')));
        }
        fixture.consumed.add(approvalId);
        return Promise.resolve(
          ok({
            draftId: input.params.id,
            payloadHash: input.body.payloadHash,
            create: { status: 'succeeded' as const },
            issueKey: 'DEMO-1',
          }),
        );
      },
      updateDescription: unused,
      drift: unused,
    },
    boards: {
      boards: () => Promise.resolve(ok({ items: [] })),
      iterations: () => Promise.resolve(ok({ items: [] })),
    },
    provider: {
      describe: (_ctx, input) =>
        input.query.project === 'unknown'
          ? Promise.resolve(err(appError('unavailable', 'provider is not available')))
          : Promise.resolve(
              ok({
                id: fixture.providerId,
                label: 'Local files',
                capabilities: { boards: false, iterations: false, publish: true, search: true },
              }),
            ),
      search: (_ctx, input) => {
        fixture.searches.push(input.query);
        return Promise.resolve(ok({ items: [ISSUE], nextCursor: null }));
      },
      operate: (_ctx, input) => {
        const approvalId = input.body.approvalId;
        if (approvalId === undefined) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        return Promise.resolve(
          ok({ op: input.body.op, status: 'succeeded' as const, issue: ISSUE, comment: null }),
        );
      },
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  approvals: FakeApprovals;
  fixture: Fixture;
}> {
  const fixture: Fixture = {
    publishCalls: 0,
    searches: [],
    consumed: new Set(),
    writesOn: true,
    providerId: 'local_md',
    interview: [{ type: 'delta', text: 'hello' }],
    unknownOutcome: false,
  };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerTicketsRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

async function issueApproval(approvals: FakeApprovals, action: ApprovalAction): Promise<string> {
  const issued = await approvals.issue(
    {},
    { action, payload: {}, binding: { destination: 'local_md:DEMO' } },
  );
  if (!issued.ok) {
    throw new Error('approval was not issued');
  }
  return issued.value.id;
}

function publishBody(approvalId: string | undefined, payloadHash = HASH): Record<string, unknown> {
  return {
    payloadHash,
    ...(approvalId === undefined ? {} : { approvalId }),
    placement: { kind: 'backlog', boardId: 'board-1' },
  };
}

describe('ticket routes', () => {
  it('registers every tickets and provider table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, TICKETS_ROUTES, prefix);
      assertTableCoverage(app, TICKETS_V2_ROUTES, prefix);
    }
    await app.close();
  });

  it('rejects an unknown field in a draft publish body before the service runs', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: { ...publishBody(undefined), surprise: true },
    });
    expect(response.statusCode).toBe(400);
    expect(fixture.publishCalls).toBe(0);
    await app.close();
  });

  it('answers approval_required when publish has no approval id', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(undefined),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('approval_required');
    await app.close();
  });

  it('answers approval_invalid when the approval is bound to another payload hash', async () => {
    const { app, approvals } = await build();
    const approvalId = await issueApproval(approvals, 'ticket.issue.create');
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId, OTHER_HASH),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('approval_invalid');
    await app.close();
  });

  it('publishes once and answers approval_used when the approval is reused', async () => {
    const { app, approvals, fixture } = await build();
    const approvalId = await issueApproval(approvals, 'ticket.issue.create');
    const first = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ issueKey: string }>().issueKey).toBe('DEMO-1');
    const second = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId),
    });
    expect(second.statusCode).toBe(409);
    expect(second.json<{ code: string }>().code).toBe('approval_used');
    expect(fixture.publishCalls).toBe(1);
    await app.close();
  });

  it('answers toggle_off when provider writes are off', async () => {
    const { app, approvals, fixture } = await build();
    fixture.writesOn = false;
    const approvalId = await issueApproval(approvals, 'ticket.issue.create');
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('toggle_off');
    await app.close();
  });

  it('answers unsupported_in_none_mode when the provider is none', async () => {
    const { app, approvals, fixture } = await build();
    fixture.providerId = 'none';
    const approvalId = await issueApproval(approvals, 'ticket.issue.create');
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId),
    });
    expect(response.statusCode).toBe(422);
    expect(response.json<{ code: string }>().code).toBe('unsupported_in_none_mode');
    await app.close();
  });

  it('returns unknown_outcome as is and makes no second service call', async () => {
    const { app, approvals, fixture } = await build();
    fixture.unknownOutcome = true;
    const approvalId = await issueApproval(approvals, 'ticket.issue.create');
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(PORT),
      payload: publishBody(approvalId),
    });
    expect(response.statusCode).toBe(502);
    expect(response.json<{ code: string }>().code).toBe('unknown_outcome');
    expect(fixture.publishCalls).toBe(1);
    await app.close();
  });

  it('rejects a board lookup that names no container', async () => {
    const { app } = await build();
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/tickets/boards',
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(400);
    const present = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/tickets/boards?container=DEMO',
      headers: authHeaders(PORT),
    });
    expect(present.statusCode).toBe(200);
    await app.close();
  });

  it('describes the active provider and answers 503 for an unavailable one', async () => {
    const { app } = await build();
    const described = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/ticket-provider?project=billing',
      headers: authHeaders(PORT),
    });
    expect(described.statusCode).toBe(200);
    expect(described.json<{ id: string; label: string }>()).toMatchObject({
      id: 'local_md',
      label: 'Local files',
    });
    const unavailable = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/ticket-provider?project=unknown',
      headers: authHeaders(PORT),
    });
    expect(unavailable.statusCode).toBe(503);
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/ticket-provider',
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it('validates the canonical ticket query before searching', async () => {
    const { app, fixture } = await build();
    const valid = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/tickets?container=DEMO&limit=5&statusCategories=todo',
      headers: authHeaders(PORT),
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json<{ items: { externalKey: string }[] }>().items[0]?.externalKey).toBe('DEMO-1');
    expect(fixture.searches).toHaveLength(1);

    for (const url of [
      '/api/v2/ws/ws-oss/tickets',
      '/api/v2/ws/ws-oss/tickets?limit=500',
      '/api/v2/ws/ws-oss/tickets?vendorQuery=x',
    ]) {
      const invalid = await app.inject({ method: 'GET', url, headers: authHeaders(PORT) });
      expect(invalid.statusCode).toBe(400);
    }
    expect(fixture.searches).toHaveLength(1);
    await app.close();
  });

  it('requires an approval for a ticket operation and rejects an unknown operation', async () => {
    const { app, approvals } = await build();
    const comment = {
      op: 'comment',
      payload: { key: 'DEMO-1', bodyMd: 'Looks good' },
    };
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/tickets/ops',
      headers: authHeaders(PORT),
      payload: comment,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');

    const approvalId = await issueApproval(approvals, 'ticket.comment.create');
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/tickets/ops',
      headers: authHeaders(PORT),
      payload: { ...comment, approvalId },
    });
    expect(allowed.statusCode).toBe(200);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/tickets/ops',
      headers: authHeaders(PORT),
      payload: { op: 'delete', payload: { key: 'DEMO-1' } },
    });
    expect(unknown.statusCode).toBe(400);
    await app.close();
  });

  it('relays interview turns as server-sent events', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/interview`,
      headers: authHeaders(PORT),
      payload: { message: 'Describe the goal' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('event: delta');
    await app.close();
  });

  it('ends the interview with one error event when the gateway is unavailable', async () => {
    const { app, fixture } = await build();
    fixture.interview = [
      { type: 'unavailable', reason: 'Gateway is not available' },
      { type: 'delta', text: 'never sent' },
    ];
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/interview`,
      headers: authHeaders(PORT),
      payload: { message: 'Describe the goal' },
    });
    expect(response.body.match(/event: error/g)).toHaveLength(1);
    expect(response.body).toContain('"code":"unavailable"');
    expect(response.body).not.toContain('never sent');
    await app.close();
  });
});
