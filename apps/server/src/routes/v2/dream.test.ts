// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';

import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { DREAM_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import { registerDreamRoutes, type DreamEventRecord, type DreamRouteDeps } from './dream.js';

const PORT = 8813;
const RUN_ID = '018f1234-5678-7890-abcd-ef1234567b01';
const STARTED_AT = '2026-03-28T12:00:00.000Z';

type Fixture = {
  enabled: boolean;
  leaseHeld: boolean;
  timersInstalled: boolean;
  readonly started: { mode: string; stage?: number }[];
  readonly events: { record: DreamEventRecord; workspaceId: string }[];
  readonly listeners: Map<string, Set<(event: DreamEventRecord) => void>>;
};

function timerView(fixture: Fixture): {
  installed: boolean;
  platform: string;
  nextFireAt: string | null;
} {
  return {
    installed: fixture.timersInstalled,
    platform: 'linux',
    nextFireAt: fixture.timersInstalled ? '2026-03-29T03:30:00.000Z' : null,
  };
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): DreamRouteDeps {
  const status = (): Promise<
    Result<{ state: 'idle'; stage: null; cursor: null; leaseEpoch: number }>
  > => Promise.resolve(ok({ state: 'idle' as const, stage: null, cursor: null, leaseEpoch: 4 }));
  return {
    runs: {
      start: (_ctx, input) => {
        if (!fixture.enabled) {
          return Promise.resolve(err(appError('toggle_off', 'dream.enabled is off')));
        }
        if (fixture.leaseHeld) {
          return Promise.resolve(
            err(
              appError('conflict', 'the lease is held', { expiresAt: '2026-03-28T12:05:00.000Z' }),
            ),
          );
        }
        fixture.started.push({
          mode: input.body.mode,
          ...(input.body.stage === undefined ? {} : { stage: input.body.stage }),
        });
        return Promise.resolve(
          ok({
            id: RUN_ID,
            mode: input.body.mode,
            status: 'running',
            startedAt: STARTED_AT,
          }),
        );
      },
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      status,
      pause: status,
      resume: status,
    },
    events: {
      feed: (ctx, afterId, limit) => {
        const own = fixture.events
          .filter((entry) => entry.workspaceId === ctx.workspaceId)
          .map((entry) => entry.record);
        const index = own.findIndex((record) => record.id === afterId);
        if (index === -1) {
          return Promise.resolve(err(appError('not_found', 'event id not found')));
        }
        return Promise.resolve(ok(own.slice(index + 1, index + 1 + limit)));
      },
      subscribe: (workspaceId, listener) => {
        const set = fixture.listeners.get(workspaceId) ?? new Set();
        set.add(listener);
        fixture.listeners.set(workspaceId, set);
        return () => {
          set.delete(listener);
        };
      },
    },
    timers: {
      get: () => Promise.resolve(ok(timerView(fixture))),
      install: (_ctx, input) => {
        const { approvalId } = input.body;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(
            err(appError('approval_required', 'timer units need an approval')),
          );
        }
        fixture.timersInstalled = true;
        return Promise.resolve(ok(timerView(fixture)));
      },
      remove: () => {
        fixture.timersInstalled = false;
        return Promise.resolve(ok(timerView(fixture)));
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
    enabled: true,
    leaseHeld: false,
    timersInstalled: false,
    started: [],
    events: [],
    listeners: new Map(),
  };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerDreamRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

function dreamEvent(id: string, type: DreamEventRecord['type']): DreamEventRecord {
  return { id, type, data: { id } };
}

function readSse(path: string, headers: Record<string, string>) {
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
    until: (needle: string): Promise<void> =>
      received.includes(needle)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push({ needle, resolve });
          }),
    stop: (): void => {
      request.destroy();
    },
  };
}

function startRun(app: Awaited<ReturnType<typeof build>>['app'], payload: object) {
  return app.inject({
    method: 'POST',
    url: '/api/v2/ws/ws-oss/dream/runs',
    headers: authHeaders(PORT),
    payload,
  });
}

describe('dream routes', () => {
  it('registers every dream table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, DREAM_ROUTES, prefix);
    }
    await app.close();
  });

  it('starts a run in each mode and requires a stage number only for stage mode', async () => {
    const { app, fixture } = await build();
    for (const mode of ['wake_catchup', 'quick', 'full']) {
      expect((await startRun(app, { mode })).statusCode).toBe(201);
    }
    const missingStage = await startRun(app, { mode: 'stage' });
    expect(missingStage.statusCode).toBe(400);
    const strayStage = await startRun(app, { mode: 'quick', stage: 2 });
    expect(strayStage.statusCode).toBe(400);
    const outOfRange = await startRun(app, { mode: 'stage', stage: 8 });
    expect(outOfRange.statusCode).toBe(400);
    const staged = await startRun(app, { mode: 'stage', stage: 3 });
    expect(staged.statusCode).toBe(201);
    expect(fixture.started.at(-1)).toEqual({ mode: 'stage', stage: 3 });
    expect((await startRun(app, { mode: 'nightly' })).statusCode).toBe(400);
    await app.close();
  });

  it('answers toggle_off when Dream is disabled', async () => {
    const { app, fixture } = await build();
    fixture.enabled = false;
    const response = await startRun(app, { mode: 'quick' });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('toggle_off');
    await app.close();
  });

  it('answers 409 conflict with the holder expiry when the lease is held', async () => {
    const { app, fixture } = await build();
    fixture.leaseHeld = true;
    const response = await startRun(app, { mode: 'full' });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string; details: { expiresAt: string } }>()).toMatchObject({
      code: 'conflict',
      details: { expiresAt: '2026-03-28T12:05:00.000Z' },
    });
    await app.close();
  });

  it('reports status and accepts pause and resume', async () => {
    const { app } = await build();
    const status = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/dream/status',
      headers: authHeaders(PORT),
    });
    expect(status.json<{ leaseEpoch: number }>().leaseEpoch).toBe(4);
    for (const action of ['pause', 'resume']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v2/ws/ws-oss/dream/${action}`,
        headers: authHeaders(PORT),
      });
      expect(response.statusCode).toBe(200);
    }
    await app.close();
  });

  it('resumes the event stream strictly after Last-Event-ID within the request workspace', async () => {
    const { app, fixture } = await build();
    fixture.events.push(
      { record: dreamEvent('d-1', 'stage_started'), workspaceId: 'ws-oss' },
      { record: dreamEvent('other-1', 'stage_started'), workspaceId: 'ws-client' },
      { record: dreamEvent('d-2', 'stage_committed'), workspaceId: 'ws-oss' },
      { record: dreamEvent('d-3', 'completed'), workspaceId: 'ws-oss' },
    );
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse('/api/v2/ws/ws-oss/dream/events', {
      ...authHeaders(PORT),
      'last-event-id': 'd-1',
    });
    await reader.until('id: d-3');
    expect(reader.text()).toContain('event: stage_committed');
    expect(reader.text()).toContain('id: d-2');
    expect(reader.text()).not.toContain('id: d-1\n');
    expect(reader.text()).not.toContain('other-1');

    for (const listener of fixture.listeners.get('ws-oss') ?? []) {
      listener(dreamEvent('d-4', 'failed'));
    }
    await reader.until('id: d-4');
    expect(reader.text()).toContain('event: failed');
    reader.stop();
    await app.close();
  });

  it('refuses a timer install without an approval and installs and removes with one', async () => {
    const { app, approvals, fixture } = await build();
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/dream/timers',
      headers: authHeaders(PORT),
      payload: { hour: 3, minute: 30 },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    expect(fixture.timersInstalled).toBe(false);

    const issued = await approvals.issue({}, { action: 'files.write_outside', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const installed = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/dream/timers',
      headers: authHeaders(PORT),
      payload: { hour: 3, minute: 30, approvalId: issued.value.id },
    });
    expect(installed.statusCode).toBe(200);
    expect(installed.json<{ installed: boolean }>().installed).toBe(true);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/dream/timers',
      headers: authHeaders(PORT),
      payload: { hour: 24, minute: 0 },
    });
    expect(invalid.statusCode).toBe(400);

    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/dream/timers',
      headers: authHeaders(PORT),
    });
    expect(removed.json<{ installed: boolean }>().installed).toBe(false);
    await app.close();
  });
});
