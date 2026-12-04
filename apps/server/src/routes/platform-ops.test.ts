// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { authHeaders, buildRouteHarness, type RouteHarness } from './route-test-support.js';

const PORT = 8782;

async function draftMessage(harness: RouteHarness, to = '#team'): Promise<string> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/v2/ws/ws-oss/outbox',
    headers: authHeaders(PORT),
    payload: {
      destination: { type: 'channel', to },
      text: 'Release notes are ready',
      source: { kind: 'manual', id: 'note-1' },
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

async function issueApproval(harness: RouteHarness, destination: string): Promise<string> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/v2/ws/ws-oss/approvals',
    headers: authHeaders(PORT),
    payload: { action: 'slack.post', payload: { text: 'x' }, binding: { destination } },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

describe('outbox routes', () => {
  it('drafts a message and pages the outbox with an opaque cursor', async () => {
    const harness = await buildRouteHarness(PORT);
    await draftMessage(harness);
    await draftMessage(harness, '#other');
    const first = await harness.app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/outbox?limit=1',
      headers: authHeaders(PORT),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ items: { id: string }[]; nextCursor: string | null }>();
    expect(firstBody.items).toHaveLength(1);
    expect(firstBody.nextCursor).not.toBeNull();

    const second = await harness.app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/outbox?limit=1&cursor=${firstBody.nextCursor}`,
      headers: authHeaders(PORT),
    });
    const secondBody = second.json<{ items: { id: string }[]; nextCursor: string | null }>();
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.items[0]?.id).not.toBe(firstBody.items[0]?.id);
    expect(secondBody.nextCursor).toBeNull();
    await harness.app.close();
  });

  it('answers approval_required when approve has no approval id', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness);
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('approval_required');
    expect(harness.outbox.messages.get(id)?.status).toBe('awaiting_approval');
    await harness.app.close();
  });

  it('answers approval_required when the approval was never issued', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness);
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId: '00000000-0000-4000-8000-0000000000aa' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('approval_required');
    await harness.app.close();
  });

  it('refuses an approval issued for another destination', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness, '#team');
    const approvalId = await issueApproval(harness, '#elsewhere');
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('approval_invalid');
    expect(harness.outbox.messages.get(id)?.status).toBe('awaiting_approval');
    await harness.app.close();
  });

  it('rejects extra properties on send and sends nothing', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness);
    const approvalId = await issueApproval(harness, '#team');
    await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/send`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ code: string }>().code).toBe('validation_failed');
    expect(harness.outbox.sent).toEqual([]);
    await harness.app.close();
  });

  it('refuses to send a message that is not approved and sends nothing', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness);
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/send`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('conflict');
    expect(harness.outbox.sent).toEqual([]);
    await harness.app.close();
  });

  it('consumes the approval once on approve and posts on a separate send step', async () => {
    const harness = await buildRouteHarness(PORT);
    const id = await draftMessage(harness);
    const approvalId = await issueApproval(harness, '#team');

    const approved = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json<{ status: string }>().status).toBe('approved');
    expect(harness.outbox.sent).toEqual([]);

    const replay = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json<{ code: string }>().code).toBe('approval_used');

    const sent = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/send`,
      headers: authHeaders(PORT),
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json<{ delivery: string }>().delivery).toBe('posted');
    expect(harness.outbox.sent).toEqual([id]);
    await harness.app.close();
  });

  it('returns the copy-and-link fallback when posting is switched off', async () => {
    const harness = await buildRouteHarness(PORT);
    harness.outbox.slackPostOn = false;
    const id = await draftMessage(harness);
    const approvalId = await issueApproval(harness, '#team');
    await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
      headers: authHeaders(PORT),
      payload: { approvalId },
    });
    const sent = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/outbox/${id}/send`,
      headers: authHeaders(PORT),
    });
    expect(sent.statusCode).toBe(200);
    const body = sent.json<{ delivery: string; deepLink: string }>();
    expect(body.delivery).toBe('copy_and_link');
    expect(body.deepLink).toContain('https://');
    expect(harness.outbox.sent).toEqual([]);
    await harness.app.close();
  });
});

describe('sql and ecosystem routes', () => {
  it('drafts a SQL question on the default target without executing it', async () => {
    const harness = await buildRouteHarness(PORT);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/sql/questions',
      headers: authHeaders(PORT),
      payload: { question: 'How many units exist?' },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ target: string; executed: boolean }>();
    expect(body.target).toBe('analytics');
    expect(body.executed).toBe(false);
    await harness.app.close();
  });

  it('answers toggle_off when SQL execution is switched off', async () => {
    const harness = await buildRouteHarness(PORT);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/sql/00000000-0000-4000-8000-0000000000bb/execute',
      headers: authHeaders(PORT),
      payload: { approvalId: '00000000-0000-4000-8000-0000000000cc' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('toggle_off');
    await harness.app.close();
  });

  it('starts a read-only ecosystem scan and refuses apply while the toggle is off', async () => {
    const harness = await buildRouteHarness(PORT);
    const scan = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ecosystem/scans',
      headers: authHeaders(PORT),
    });
    expect(scan.statusCode).toBe(201);
    expect(scan.json<{ entries: unknown[] }>().entries).toEqual([]);

    const apply = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ecosystem/apply',
      headers: authHeaders(PORT),
      payload: { approvalId: '00000000-0000-4000-8000-0000000000dd' },
    });
    expect(apply.statusCode).toBe(403);
    expect(apply.json<{ code: string }>().code).toBe('toggle_off');
    await harness.app.close();
  });

  it('restores without an approval and appends an audit event', async () => {
    const harness = await buildRouteHarness(PORT);
    const restore = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ecosystem/restore',
      headers: authHeaders(PORT),
      payload: { date: '2026-03-01' },
    });
    expect(restore.statusCode).toBe(200);
    expect(restore.json<{ applied: number; archiveDate: string }>()).toEqual({
      applied: 2,
      archiveDate: '2026-03-01',
    });
    expect(harness.approvals.tokens.size).toBe(0);

    const audit = await harness.app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/audit',
      headers: authHeaders(PORT),
    });
    expect(audit.json<{ items: { type: string }[] }>().items.map((item) => item.type)).toContain(
      'ecosystem.restored',
    );
    await harness.app.close();
  });
});

describe('exports, imports and backups routes', () => {
  it('creates and lists exports and imports an archive by path', async () => {
    const harness = await buildRouteHarness(PORT);
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/exports',
      headers: authHeaders(PORT),
      payload: { kind: 'knowledge', targetVisibility: 'team' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<{ kind: string }>().kind).toBe('knowledge');

    const badFilter = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/exports',
      headers: authHeaders(PORT),
      payload: { kind: 'knowledge', filter: { ids: [1] } },
    });
    expect(badFilter.statusCode).toBe(400);

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/exports',
      headers: authHeaders(PORT),
    });
    expect(listed.statusCode).toBe(200);

    const imported = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/imports',
      headers: authHeaders(PORT),
      payload: { path: '/tmp/export.md' },
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json<{ status: string }>().status).toBe('completed');

    const empty = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/imports',
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    await harness.app.close();
  });

  it('creates a backup with its size and digest and lists backups', async () => {
    const harness = await buildRouteHarness(PORT);
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/backups',
      headers: authHeaders(PORT),
    });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ sizeBytes: number; sha256: string }>();
    expect(body.sizeBytes).toBe(4096);
    expect(body.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(harness.backupsCreated).toHaveLength(1);

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/backups',
      headers: authHeaders(PORT),
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ items: { sha256: string }[] }>().items[0]?.sha256).toMatch(
      /^[a-f0-9]{64}$/,
    );
    await harness.app.close();
  });
});

describe('chat and tool-call routes', () => {
  it('opens a chat session', async () => {
    const harness = await buildRouteHarness(PORT);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/chats',
      headers: authHeaders(PORT),
      payload: { chatKind: 'brain', subjectRef: 'unit-1' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ chatKind: string; subjectRef: string }>()).toMatchObject({
      chatKind: 'brain',
      subjectRef: 'unit-1',
    });
    await harness.app.close();
  });

  it('streams one unavailable error and ends when Cursor is unavailable', async () => {
    const harness = await buildRouteHarness(PORT);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/chats/018f1234-5678-7890-abcd-ef1234567895/turns',
      headers: authHeaders(PORT),
      payload: { message: 'hello' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body.match(/^event: /gm)).toHaveLength(1);
    expect(response.body).toContain('event: error');
    expect(response.body).toContain('"code":"unavailable"');
    await harness.app.close();
  });

  it('relays agent events while Cursor is available', async () => {
    const harness = await buildRouteHarness(PORT);
    harness.cursorAvailable.value = true;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/chats/018f1234-5678-7890-abcd-ef1234567895/turns',
      headers: authHeaders(PORT),
      payload: { message: 'hello' },
    });
    expect(response.body).toContain('event: delta');
    expect(response.body).toContain('"text":"hello"');
    await harness.app.close();
  });

  it('rejects unknown and write tools before the dispatcher runs', async () => {
    const harness = await buildRouteHarness(PORT);
    const unknown = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mcp-calls',
      headers: authHeaders(PORT),
      payload: { tool: 'drop_everything', arguments: {} },
    });
    expect(unknown.statusCode).toBe(400);
    expect(harness.denied).toEqual([{ tool: 'drop_everything', reason: 'validation_failed' }]);
    const write = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mcp-calls',
      headers: authHeaders(PORT),
      payload: { tool: 'create_ticket', arguments: {} },
    });
    expect(write.statusCode).toBe(403);
    expect(harness.denied).toContainEqual({ tool: 'create_ticket', reason: 'forbidden' });
    expect(harness.dispatched).toEqual([]);

    const allowed = await harness.app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/mcp-calls',
      headers: authHeaders(PORT),
      payload: { tool: 'search_units', arguments: { q: 'x' } },
    });
    expect(allowed.statusCode).toBe(200);
    expect(harness.dispatched).toEqual(['search_units']);
    await harness.app.close();
  });
});
