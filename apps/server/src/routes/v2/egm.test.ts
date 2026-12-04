// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';

import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { EGM_ROUTES, type EgmJobResponse } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import {
  registerEgmRoutes,
  type EgmJobEventRecord,
  type EgmJobRequest,
  type EgmRouteDeps,
} from './egm.js';

const PORT = 8823;
const ISO = '2026-03-28T12:00:00.000Z';
const JOB_ID = '018f1234-5678-7890-abcd-ef1234567e01';
const SESSION_ID = '018f1234-5678-7890-abcd-ef1234567e02';
const ITEM_ID = '018f1234-5678-7890-abcd-ef1234567e03';
const SPEC_SHA = 'a'.repeat(64);
const PREFIXES = ['/api/v2/ws/ws-oss'] as const;

type Fixture = {
  readonly requests: EgmJobRequest[];
  readonly events: EgmJobEventRecord[];
  readonly listeners: Set<(record: EgmJobEventRecord) => void>;
  driftSpec: string | null;
};

function job(command: EgmJobRequest['command']): EgmJobResponse {
  return {
    id: JOB_ID,
    command,
    status: 'running',
    sessionId: command === 'bootstrap' ? null : SESSION_ID,
    createdAt: ISO,
    completedAt: null,
    errorCode: null,
  };
}

function buildDeps(fixture: Fixture): EgmRouteDeps {
  return {
    jobs: {
      start: (_ctx, request) => {
        fixture.requests.push(request);
        return Promise.resolve(ok(job(request.command)));
      },
      get: () => Promise.resolve(ok(job('review'))),
      driftReport: (_ctx, input) => {
        if (input.query.specSha !== fixture.driftSpec) {
          return Promise.resolve(err(appError('not_found', 'no locked spec has that hash')));
        }
        return Promise.resolve(
          ok({
            specSha256: input.query.specSha,
            entries: [
              {
                kind: 'unimplemented' as const,
                clauseId: 'clause-3',
                missingSymbols: ['retryBudget'],
              },
              {
                kind: 'undocumented_scope' as const,
                symbol: 'exportAll',
                symbolKind: 'function' as const,
                path: 'src/export.ts',
              },
            ],
          }),
        );
      },
    },
    events: {
      feed: (_ctx, _jobId, afterId, limit) => {
        if (afterId === null) {
          return Promise.resolve(ok(fixture.events.slice(0, limit)));
        }
        const index = fixture.events.findIndex((record) => record.id === afterId);
        if (index === -1) {
          return Promise.resolve(err(appError('not_found', 'event id not found')));
        }
        return Promise.resolve(ok(fixture.events.slice(index + 1, index + 1 + limit)));
      },
      subscribe: (_workspaceId, _jobId, listener) => {
        fixture.listeners.add(listener);
        return () => {
          fixture.listeners.delete(listener);
        };
      },
    },
  };
}

async function build() {
  const fixture: Fixture = {
    requests: [],
    events: [],
    listeners: new Set(),
    driftSpec: SPEC_SHA,
  };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerEgmRoutes(scope, buildDeps(fixture));
  });
  return { ...harness, fixture };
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

function jobEvent(id: string, type: EgmJobEventRecord['type']): EgmJobEventRecord {
  return { id, type, data: { type, jobId: JOB_ID } };
}

describe('EGM routes', () => {
  it('registers every EGM table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, EGM_ROUTES, prefix);
    }
    await app.close();
  });

  it('starts each of the five commands as a job', async () => {
    const { app, fixture } = await build();
    const bodies: Record<string, object> = {
      bootstrap: { workItemId: ITEM_ID, repoSlug: 'acme/app' },
      brainstorm: { sessionId: SESSION_ID, prompt: 'What could go wrong?' },
      draft: { sessionId: SESSION_ID },
      review: { sessionId: SESSION_ID, specMarkdown: '# Spec', targetRepoFiles: ['src/a.ts'] },
      resolve: {
        sessionId: SESSION_ID,
        specSha256: SPEC_SHA,
        decisions: [{ findingId: 'f-1', outcome: 'accepted' }],
      },
    };
    for (const prefix of PREFIXES) {
      for (const [command, payload] of Object.entries(bodies)) {
        const response = await app.inject({
          method: 'POST',
          url: `${prefix}/egm/${command}`,
          headers: authHeaders(PORT),
          payload,
        });
        expect(response.statusCode, `${prefix} ${command}`).toBe(201);
        expect(response.json<EgmJobResponse>()).toMatchObject({ id: JOB_ID, command });
      }
    }
    expect(fixture.requests.map((request) => request.command)).toEqual([...Object.keys(bodies)]);
    await app.close();
  });

  it('refuses an unknown command and a body that belongs to another command', async () => {
    const { app, fixture } = await build();
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/publish',
      headers: authHeaders(PORT),
      payload: { sessionId: SESSION_ID },
    });
    expect(unknown.statusCode).toBe(400);
    const mismatched = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/review',
      headers: authHeaders(PORT),
      payload: { sessionId: SESSION_ID },
    });
    expect(mismatched.statusCode).toBe(400);
    expect(mismatched.json<{ code: string }>().code).toBe('validation_failed');
    const draftWithPrompt = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/draft',
      headers: authHeaders(PORT),
      payload: { sessionId: SESSION_ID, prompt: 'extra' },
    });
    expect(draftWithPrompt.statusCode).toBe(400);
    const badHash = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/resolve',
      headers: authHeaders(PORT),
      payload: { sessionId: SESSION_ID, specSha256: 'not-a-hash', decisions: [] },
    });
    expect(badHash.statusCode).toBe(400);
    expect(fixture.requests).toHaveLength(0);
    await app.close();
  });

  it('passes only the spec and the target files to the review service', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/review',
      headers: authHeaders(PORT),
      payload: {
        sessionId: SESSION_ID,
        specMarkdown: '# Spec\n\nThe export is idempotent.',
        targetRepoFiles: ['src/export.ts', 'src/retry.ts'],
      },
    });
    expect(response.statusCode).toBe(201);
    expect(fixture.requests).toHaveLength(1);
    const [request] = fixture.requests;
    expect(request?.command).toBe('review');
    if (request?.command !== 'review') {
      throw new Error('expected a review request');
    }
    expect(Object.keys(request.input).sort()).toEqual(['specMarkdown', 'targetRepoFiles']);
    expect(request.input).toEqual({
      specMarkdown: '# Spec\n\nThe export is idempotent.',
      targetRepoFiles: ['src/export.ts', 'src/retry.ts'],
    });

    const history = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/review',
      headers: authHeaders(PORT),
      payload: {
        sessionId: SESSION_ID,
        specMarkdown: '# Spec',
        targetRepoFiles: ['src/a.ts'],
        history: ['earlier turn'],
      },
    });
    expect(history.statusCode).toBe(400);
    const outside = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/review',
      headers: authHeaders(PORT),
      payload: { sessionId: SESSION_ID, specMarkdown: '# Spec', targetRepoFiles: ['../secrets'] },
    });
    expect(outside.statusCode).toBe(400);
    expect(fixture.requests).toHaveLength(1);
    await app.close();
  });

  it('locks the reviewed spec hash and the decisions when resolving', async () => {
    const { app, fixture } = await build();
    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/egm/resolve',
      headers: authHeaders(PORT),
      payload: {
        sessionId: SESSION_ID,
        specSha256: SPEC_SHA,
        decisions: [{ findingId: 'f-1', outcome: 'amended', note: 'narrowed' }],
      },
    });
    expect(fixture.requests[0]).toEqual({
      command: 'resolve',
      sessionId: SESSION_ID,
      input: {
        specSha256: SPEC_SHA,
        decisions: [{ findingId: 'f-1', outcome: 'amended', note: 'narrowed' }],
      },
    });
    await app.close();
  });

  it('reads a job by id', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/egm/jobs/${JOB_ID}`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<EgmJobResponse>().status).toBe('running');
    await app.close();
  });

  it('lists an unimplemented clause and undocumented scope in the drift report', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/egm/drift-report?specSha=${SPEC_SHA}`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      entries: { kind: string; clauseId?: string; symbol?: string }[];
    }>();
    expect(body.entries).toEqual([
      { kind: 'unimplemented', clauseId: 'clause-3', missingSymbols: ['retryBudget'] },
      {
        kind: 'undocumented_scope',
        symbol: 'exportAll',
        symbolKind: 'function',
        path: 'src/export.ts',
      },
    ]);
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/egm/drift-report',
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/egm/drift-report?specSha=${'b'.repeat(64)}`,
      headers: authHeaders(PORT),
    });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });

  it('streams job events, resumes after Last-Event-ID and closes after completion', async () => {
    const { app, fixture } = await build();
    fixture.events.push(
      jobEvent('j-1', 'started'),
      jobEvent('j-2', 'stage'),
      jobEvent('j-3', 'finding'),
    );
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse(`/api/v2/ws/ws-oss/egm/jobs/${JOB_ID}/events`, {
      ...authHeaders(PORT),
      'last-event-id': 'j-1',
    });
    await reader.until('id: j-3');
    expect(reader.text()).toContain('event: stage');
    expect(reader.text()).not.toContain('id: j-1\n');
    for (const listener of fixture.listeners) {
      listener(jobEvent('j-4', 'completed'));
    }
    await reader.until('event: completed');
    await reader.closed();
    expect(fixture.listeners.size).toBe(0);
    await app.close();
  });

  it('closes a job stream that replays a failure', async () => {
    const { app, fixture } = await build();
    fixture.events.push(jobEvent('j-1', 'started'), jobEvent('j-2', 'failed'));
    await app.listen({ host: '127.0.0.1', port: PORT });
    const reader = readSse(`/api/v2/ws/ws-oss/egm/jobs/${JOB_ID}/events`, authHeaders(PORT));
    await reader.closed();
    expect(reader.text()).toContain('event: failed');
    await app.close();
  });
});
