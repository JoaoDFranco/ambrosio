// SPDX-License-Identifier: Apache-2.0

import type { Logger } from '@ambrosio/app-kit';
import { ok, type Clock } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';

import { SecretValue, type SecretStore } from '../../secrets/keychain';

import {
  JIRA_MAX_PAGES,
  JIRA_MAX_RETRIES,
  JIRA_MAX_RETRY_AFTER_MS,
  JiraHttpClient,
  normaliseSiteUrl,
} from './http';

const SITE = 'https://example.atlassian.invalid';
const API_TOKEN = 'token-value-123';

type FetchStep = Response | Error;

type Harness = {
  readonly client: JiraHttpClient;
  readonly calls: { url: string; init: RequestInit }[];
  readonly sleeps: number[];
  readonly logs: string[];
  readonly steps: FetchStep[];
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function build(options: { withCredentials?: boolean; siteUrl?: string } = {}): Harness {
  const calls: Harness['calls'] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const steps: FetchStep[] = [];
  const store = new Map<string, string>();
  if (options.withCredentials !== false) {
    store.set('jira.email', 'person@example.invalid');
    store.set('jira.token', API_TOKEN);
  }
  const secrets: SecretStore = {
    get: (name) => {
      const value = store.get(name);
      return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
    },
    has: (name) => Promise.resolve(ok(store.has(name))),
    set: () => Promise.resolve(ok(undefined)),
    delete: () => Promise.resolve(ok(undefined)),
  };
  const logger: Logger = {
    debug: (message, fields) => void logs.push(JSON.stringify({ message, fields })),
    info: (message, fields) => void logs.push(JSON.stringify({ message, fields })),
    warn: (message, fields) => void logs.push(JSON.stringify({ message, fields })),
    error: (message, fields) => void logs.push(JSON.stringify({ message, fields })),
    child: () => logger,
  };
  const clock: Clock = { now: () => new Date('2026-01-15T12:00:00.000Z') };
  const fetchFn = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      init: init ?? {},
    });
    const step = steps.shift();
    if (step === undefined) {
      return Promise.reject(new Error('unexpected request'));
    }
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
  }) as typeof fetch;
  const created = JiraHttpClient.create({
    siteUrl: options.siteUrl ?? SITE,
    workspaceSlug: 'demo',
    secrets,
    fetchFn,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    clock,
    logger,
  });
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return { client: created.value, calls, sleeps, logs, steps };
}

const OkSchema = Type.Object({ value: Type.Number() });

describe('JiraHttpClient', () => {
  it('sends basic credentials read at call time', async () => {
    const h = build();
    h.steps.push(json(200, { value: 1 }));
    const result = await h.client.getJson('/rest/api/3/myself', OkSchema);
    expect(result).toEqual({ ok: true, value: { value: 1 } });
    const headers = h.calls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(
      `Basic ${Buffer.from(`person@example.invalid:${API_TOKEN}`).toString('base64')}`,
    );
  });

  it('fails with a precondition error and no fetch when credentials are missing', async () => {
    const h = build({ withCredentials: false });
    const result = await h.client.getJson('/rest/api/3/myself', OkSchema);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect(h.calls).toHaveLength(0);
  });

  it('keeps the token out of logs and error details', async () => {
    const h = build();
    h.steps.push(json(403, { errorMessages: ['no access'] }));
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok).toBe(false);
    const encoded = Buffer.from(`person@example.invalid:${API_TOKEN}`).toString('base64');
    const text = JSON.stringify(result) + h.logs.join('\n');
    expect(text).not.toContain(API_TOKEN);
    expect(text).not.toContain(encoded);
  });

  it('retries a GET after Retry-After and then succeeds', async () => {
    const h = build();
    h.steps.push(json(429, {}, { 'retry-after': '2' }), json(503, {}), json(200, { value: 7 }));
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result).toEqual({ ok: true, value: { value: 7 } });
    expect(h.calls).toHaveLength(3);
    expect(h.sleeps[0]).toBe(2000);
  });

  it('bounds an oversized Retry-After and stops after the retry limit', async () => {
    const h = build();
    for (let i = 0; i <= JIRA_MAX_RETRIES; i += 1) {
      h.steps.push(json(429, {}, { 'retry-after': '99999' }));
    }
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('rate_limited');
    }
    expect(h.calls).toHaveLength(JIRA_MAX_RETRIES + 1);
    expect(Math.max(...h.sleeps)).toBe(JIRA_MAX_RETRY_AFTER_MS);
  });

  it('retries a GET after a network failure', async () => {
    const h = build();
    h.steps.push(new Error('socket hang up'), json(200, { value: 3 }));
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok).toBe(true);
    expect(h.calls).toHaveLength(2);
  });

  it('reports an unknown outcome for a POST answered with 503 and sends it once', async () => {
    const h = build();
    h.steps.push(json(503, {}));
    const result = await h.client.sendJson('POST', '/rest/api/3/issue', { fields: {} }, OkSchema);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unknown_outcome');
      expect(JSON.stringify(result.error.details)).not.toContain('fields');
    }
    expect(h.calls).toHaveLength(1);
  });

  it('reports an unknown outcome for a POST that loses its connection', async () => {
    const h = build();
    h.steps.push(new Error('reset'));
    const result = await h.client.sendJson('POST', '/rest/api/3/issue', { fields: {} }, OkSchema);
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(h.calls).toHaveLength(1);
  });

  it('retries a POST only when Jira answered 429', async () => {
    const h = build();
    h.steps.push(json(429, {}, { 'retry-after': '1' }), json(201, { value: 9 }));
    const result = await h.client.sendJson('POST', '/rest/api/3/issue', { fields: {} }, OkSchema);
    expect(result).toEqual({ ok: true, value: { value: 9 } });
    expect(h.calls).toHaveLength(2);
  });

  it('retries a read-only POST on 503', async () => {
    const h = build();
    h.steps.push(json(503, {}), json(200, { value: 1 }));
    const result = await h.client.sendJson('POST', '/rest/api/3/search/jql', {}, OkSchema, {
      readOnly: true,
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    [400, 'validation_failed'],
    [401, 'unavailable'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
  ] as const)('maps status %i to %s with the status and path in details', async (status, code) => {
    const h = build();
    h.steps.push(json(status, { errorMessages: ['reason'] }));
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(code);
      expect(result.error.details?.['status']).toBe(status);
      expect(result.error.details?.['path']).toBe('/rest/api/3/issue/DEMO-1');
    }
  });

  it('maps a timed out request to timeout for reads', async () => {
    const h = build();
    const abort = new Error('timed out');
    abort.name = 'TimeoutError';
    h.steps.push(abort);
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok === false && result.error.code).toBe('timeout');
  });

  it('rejects a response that does not match the schema', async () => {
    const h = build();
    h.steps.push(json(200, { value: 'text' }));
    const result = await h.client.getJson('/rest/api/3/issue/DEMO-1', OkSchema);
    expect(result.ok === false && result.error.code).toBe('schema_mismatch');
  });

  it('pages a startAt listing and flags truncation at the page limit', async () => {
    const h = build();
    for (let i = 0; i < JIRA_MAX_PAGES; i += 1) {
      h.steps.push(json(200, { values: [{ value: i }], total: 1000, isLast: false }));
    }
    const collected = await h.client.collectOffsetPages(
      '/rest/agile/1.0/board',
      'values',
      OkSchema,
      {},
      1,
    );
    expect(collected.ok).toBe(true);
    if (collected.ok) {
      expect(collected.value.items).toHaveLength(JIRA_MAX_PAGES);
      expect(collected.value.truncated).toBe(true);
    }
    expect(h.calls).toHaveLength(JIRA_MAX_PAGES);
  });

  it('stops paging when the listing reports its last page', async () => {
    const h = build();
    h.steps.push(
      json(200, { values: [{ value: 1 }, { value: 2 }], total: 3, isLast: false }),
      json(200, { values: [{ value: 3 }], total: 3, isLast: true }),
    );
    const collected = await h.client.collectOffsetPages(
      '/rest/agile/1.0/board',
      'values',
      OkSchema,
      {},
      2,
    );
    expect(collected.ok && collected.value.items.map((item) => item.value)).toEqual([1, 2, 3]);
    expect(collected.ok && collected.value.truncated).toBe(false);
    expect(h.calls[1]?.url).toContain('startAt=2');
  });

  it('follows next-page tokens through collectPages', async () => {
    const h = build();
    const seen: (string | null)[] = [];
    const collected = await h.client.collectPages<number>((cursor) => {
      seen.push(cursor);
      return Promise.resolve(
        ok(cursor === null ? { items: [1], next: 't2' } : { items: [2], next: null }),
      );
    });
    expect(collected.ok && collected.value.items).toEqual([1, 2]);
    expect(seen).toEqual([null, 't2']);
  });

  it('accepts only https sites and loopback http', () => {
    expect(normaliseSiteUrl('http://example.atlassian.invalid').ok).toBe(false);
    expect(normaliseSiteUrl('http://127.0.0.1:8080/').ok).toBe(true);
    expect(normaliseSiteUrl(`https://${'user'}:${'pw'}@example.atlassian.invalid`).ok).toBe(false);
    expect(normaliseSiteUrl('https://example.atlassian.invalid/')).toEqual({
      ok: true,
      value: SITE,
    });
  });

  it('refuses a download over the size limit', async () => {
    const h = build();
    h.steps.push(new Response(new Uint8Array(20), { status: 200 }));
    const result = await h.client.getBytes('/rest/api/3/attachment/content/1', 10);
    expect(result.ok === false && result.error.code).toBe('validation_failed');
  });

  it('stops reading a download without a declared length as soon as it passes the limit', async () => {
    const h = build();
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(6));
        if (pulled > 100) {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    h.steps.push(new Response(stream, { status: 200 }));
    const result = await h.client.getBytes('/rest/api/3/attachment/content/1', 10);
    expect(result.ok === false && result.error.code).toBe('validation_failed');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
  });

  it('returns the bytes of a streamed download within the limit', async () => {
    const h = build();
    h.steps.push(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const result = await h.client.getBytes('/rest/api/3/attachment/content/1', 10);
    expect(result.ok && [...result.value]).toEqual([1, 2, 3]);
  });

  it('reports an unknown outcome when a write is accepted but its answer cannot be used', async () => {
    const schema = Type.Object({ id: Type.String() });
    const malformed = build();
    malformed.steps.push(new Response('not json', { status: 201 }));
    const parse = await malformed.client.sendJson('POST', '/rest/api/3/issue', {}, schema);
    expect(parse.ok === false && parse.error.code).toBe('unknown_outcome');
    expect(parse.ok === false && parse.error.details).toEqual({
      method: 'POST',
      path: '/rest/api/3/issue',
      status: 201,
    });

    const wrongShape = build();
    wrongShape.steps.push(json(201, { other: 1 }));
    const shape = await wrongShape.client.sendJson('POST', '/rest/api/3/issue', {}, schema);
    expect(shape.ok === false && shape.error.code).toBe('unknown_outcome');
    expect(wrongShape.calls).toHaveLength(1);

    const search = build();
    search.steps.push(json(200, { other: 1 }));
    const read = await search.client.sendJson('POST', '/rest/api/3/search/jql', {}, schema, {
      readOnly: true,
    });
    expect(read.ok === false && read.error.code).toBe('schema_mismatch');
  });
});
