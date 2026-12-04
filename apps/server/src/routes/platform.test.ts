// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';

import { describe, expect, it } from 'vitest';
import { PLATFORM_ROUTES, SESSION_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildRouteHarness, eventRecord } from './route-test-support.js';

const PORT = 8781;
const HOST = `127.0.0.1:${PORT}`;
const MOUNTS = ['/api/v2/ws/ws-oss'] as const;

type SseReader = {
  readonly text: () => string;
  readonly until: (needle: string) => Promise<void>;
  readonly stop: () => void;
};

function readSse(path: string, headers: Record<string, string>): SseReader {
  let received = '';
  const waiters: { needle: string; resolve: () => void }[] = [];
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
  });
  request.on('error', () => undefined);
  return {
    text: () => received,
    until: (needle) =>
      received.includes(needle)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push({ needle, resolve });
          }),
    stop: () => {
      request.destroy();
    },
  };
}

describe('platform routes', () => {
  it('registers every session and platform table route on both mounts', async () => {
    const { app } = await buildRouteHarness(PORT);
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, SESSION_ROUTES, prefix);
      assertTableCoverage(app, PLATFORM_ROUTES, prefix);
    }
    await app.close();
  });

  it('answers a platform route under the alias and the workspace prefix alike', async () => {
    const { app } = await buildRouteHarness(PORT);
    for (const mount of MOUNTS) {
      const response = await app.inject({
        method: 'GET',
        url: `${mount}/workspaces`,
        headers: authHeaders(PORT),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ items: { key: string }[] }>().items.map((item) => item.key)).toEqual([
        'ws-oss',
        'ws-client',
      ]);
    }
    await app.close();
  });

  it('refuses an unauthenticated audit read with problem+json', async () => {
    const { app } = await buildRouteHarness(PORT);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/audit',
      headers: { host: HOST },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
    await app.close();
  });

  it('returns audit events as an envelope page and rejects a page size above the maximum', async () => {
    const { app, eventLog } = await buildRouteHarness(PORT);
    eventLog.append(eventRecord('event-1'));
    const page = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/audit?limit=10',
      headers: authHeaders(PORT),
    });
    expect(page.statusCode).toBe(200);
    const body = page.json<{ items: { id: string; type: string }[]; nextCursor: string | null }>();
    expect(body.items.map((item) => item.id)).toEqual(['event-1']);
    expect(body.nextCursor).toBeNull();

    const tooLarge = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/audit?limit=201',
      headers: authHeaders(PORT),
    });
    expect(tooLarge.statusCode).toBe(400);
    expect(tooLarge.json<{ code: string }>().code).toBe('validation_failed');

    const unknownType = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/audit?type=not.an.event',
      headers: authHeaders(PORT),
    });
    expect(unknownType.statusCode).toBe(400);
    await app.close();
  });

  it('rejects an unknown approval action', async () => {
    const { app, approvals } = await buildRouteHarness(PORT);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/approvals',
      headers: authHeaders(PORT),
      payload: { action: 'repo.delete', payload: {} },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ code: string }>().code).toBe('validation_failed');
    expect(approvals.tokens.size).toBe(0);
    await app.close();
  });

  it('issues an approval that expires fifteen minutes after issue and never re-issues on read', async () => {
    const { app, approvals } = await buildRouteHarness(PORT);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/approvals',
      headers: authHeaders(PORT),
      payload: {
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#team' },
      },
    });
    expect(created.statusCode).toBe(201);
    const view = created.json<{
      id: string;
      issuedAt: string;
      expiresAt: string;
      payloadHash: string;
    }>();
    expect(Date.parse(view.expiresAt) - Date.parse(view.issuedAt)).toBe(15 * 60 * 1000);
    expect(view.payloadHash).toMatch(/^sha256:/);

    const read = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/approvals/${view.id}`,
      headers: authHeaders(PORT),
    });
    expect(read.statusCode).toBe(200);
    expect(read.json<{ id: string }>().id).toBe(view.id);
    expect(approvals.tokens.size).toBe(1);

    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/approvals/00000000-0000-4000-8000-0000000000ff',
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('marks locked toggles as locked', async () => {
    const { app } = await buildRouteHarness(PORT);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/toggles',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const items = response.json<{ items: { key: string; locked: boolean; setByLayer: string }[] }>()
      .items;
    expect(items.find((item) => item.key === 'intake.enabled')).toMatchObject({
      locked: true,
      setByLayer: 'core',
    });
    await app.close();
  });

  it('refuses a locked settings change and leaves the value untouched', async () => {
    const { app, toggles } = await buildRouteHarness(PORT);
    const before = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
    });
    const initial = before.json<{ values: Record<string, unknown> }>().values['runs.maxConcurrent'];

    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
      payload: { values: { 'runs.maxConcurrent': 99 } },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ code: string }>().code).toBe('forbidden');
    expect(toggles.writes).toEqual([]);

    const after = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
    });
    expect(after.json<{ values: Record<string, unknown> }>().values['runs.maxConcurrent']).toBe(
      initial,
    );

    const accepted = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
      payload: { values: { 'runs.maxConcurrent': 3 } },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json<{ values: Record<string, unknown> }>().values['runs.maxConcurrent']).toBe(
      3,
    );
    await app.close();
  });

  it('lists model profiles and starts a bakeoff', async () => {
    const { app } = await buildRouteHarness(PORT);
    const models = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/models',
      headers: authHeaders(PORT),
    });
    expect(models.statusCode).toBe(200);
    expect(models.json<{ profiles: { jobs: object } }>().profiles.jobs).toHaveProperty('decision');

    const bakeoff = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/models/bakeoffs',
      headers: authHeaders(PORT),
      payload: { job: 'summary' },
    });
    expect(bakeoff.statusCode).toBe(201);
    expect(bakeoff.json<{ job: string }>().job).toBe('summary');
    await app.close();
  });

  it('resumes the event stream strictly after Last-Event-ID within the request workspace', async () => {
    const harness = await buildRouteHarness(PORT);
    const { app, eventLog } = harness;
    eventLog.append(eventRecord('event-1'));
    eventLog.append(eventRecord('event-2'));
    eventLog.append(eventRecord('event-3'));
    await app.listen({ host: '127.0.0.1', port: PORT });

    const reader = readSse('/api/v2/ws/ws-oss/events', {
      ...authHeaders(PORT),
      'last-event-id': 'event-1',
    });
    await reader.until('id: event-3');
    expect(reader.text()).toContain('id: event-2');
    expect(reader.text()).not.toContain('id: event-1\n');
    expect(reader.text()).toContain('event: approval.issued');

    eventLog.emit('ws-client', eventRecord('event-other'));
    eventLog.emit('ws-oss', eventRecord('event-4'));
    await reader.until('id: event-4');
    expect(reader.text()).not.toContain('event-other');

    reader.stop();
    await app.close();
  });

  it('replays only events of the request workspace after Last-Event-ID', async () => {
    const harness = await buildRouteHarness(PORT);
    const { app, eventLog } = harness;
    eventLog.append(eventRecord('oss-1'), 'ws-oss');
    eventLog.append(eventRecord('client-1'), 'ws-client');
    eventLog.append(eventRecord('oss-2'), 'ws-oss');
    eventLog.append(eventRecord('client-2'), 'ws-client');
    eventLog.append(eventRecord('oss-3'), 'ws-oss');
    await app.listen({ host: '127.0.0.1', port: PORT });

    const reader = readSse('/api/v2/ws/ws-oss/events', {
      ...authHeaders(PORT),
      'last-event-id': 'oss-1',
    });
    await reader.until('id: oss-3');
    expect(reader.text()).toContain('id: oss-2');
    expect(reader.text()).not.toContain('client-');

    reader.stop();
    await app.close();
  });

  it('refuses a settings batch with one locked key before writing any key', async () => {
    const { app, toggles } = await buildRouteHarness(PORT);
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
      payload: { values: { 'runs.maxConcurrent': 99, 'outbox.dailyPostLimit': 5 } },
    });
    expect(refused.statusCode).toBe(403);
    expect(toggles.writes).toEqual([]);
    expect(toggles.values.size).toBe(0);

    const reversed = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/settings',
      headers: authHeaders(PORT),
      payload: { values: { 'outbox.dailyPostLimit': 5, 'runs.maxConcurrent': 99 } },
    });
    expect(reversed.statusCode).toBe(403);
    expect(toggles.writes).toEqual([]);
    await app.close();
  });
});
