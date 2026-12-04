// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';

import { compileValidator, IdSchema } from '@ambrosio/schemas';

import { createApiClient, fillParams, REQUEST_TIMEOUT_MS } from './client.js';

describe('createApiClient', () => {
  it('sends Bearer on GET and Bearer plus CSRF header on POST', async () => {
    const calls: RequestInit[] = [];
    const fetchMock: typeof fetch = vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push(init ?? {});
        return Promise.resolve(
          new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
        );
      },
    );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 'secret-token',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    await client.request('GET', '/health');
    await client.request('POST', '/session', { body: { x: 1 } });

    expect(calls.length).toBeGreaterThanOrEqual(2);
    const getInit = calls[0];
    const postInit = calls[1];
    if (getInit === undefined || postInit === undefined) {
      throw new Error('expected two fetch calls');
    }
    const getHeaders = new Headers(getInit.headers);
    const postHeaders = new Headers(postInit.headers);

    expect(getHeaders.get('Authorization')).toBe('Bearer secret-token');
    expect(getHeaders.get('Accept')).toBe('application/json');
    expect(getHeaders.get('x-ambrosio-csrf')).toBeNull();

    expect(postHeaders.get('Authorization')).toBe('Bearer secret-token');
    expect(postHeaders.get('x-ambrosio-csrf')).toBe('cli');
    expect(postHeaders.get('content-type')).toBe('application/json');
  });

  it('maps problem+json 409 approval_required to AppError', async () => {
    const body = JSON.stringify({
      type: 'about:blank',
      title: 'Approval required',
      status: 409,
      code: 'approval_required',
      details: { runId: 'r1' },
    });
    const fetchMock: typeof fetch = vi.fn(() =>
      Promise.resolve(
        new Response(body, {
          status: 409,
          headers: { 'content-type': 'application/problem+json' },
        }),
      ),
    );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const result = await client.request('GET', '/runs');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_required');
      expect(result.error.details?.['status']).toBe(409);
    }
  });

  it('does not follow redirects and maps a 3xx response to external_failed', async () => {
    const calls: RequestInit[] = [];
    const fetchMock: typeof fetch = vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push(init ?? {});
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://example.com/' } }),
        );
      },
    );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 'secret-token',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const result = await client.request('GET', '/health');
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls.length).toBe(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(result.error.details?.['status']).toBe(302);
    }
  });

  it('maps connection refused to unavailable with an ambrosio up hint', async () => {
    const fetchMock: typeof fetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })),
    );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const result = await client.request('GET', '/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details?.['hint']).toBe('ambrosio up');
    }
  });

  it('maps fetch failure when errno is on cause to unavailable', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const err = new TypeError('fetch failed', { cause });
    const fetchMock: typeof fetch = vi.fn(() => Promise.reject(err));

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const result = await client.request('GET', '/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('maps AggregateError with ECONNREFUSED in errors to unavailable', async () => {
    const sub = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    const agg = new AggregateError([sub], 'fetch failed');
    const fetchMock: typeof fetch = vi.fn(() => Promise.reject(agg));

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const result = await client.request('GET', '/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('times out when fetch stalls until the request abort signal fires', async () => {
    const fetchMock: typeof fetch = vi.fn(async (_url, init?: RequestInit) => {
      await new Promise<void>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig === undefined || sig === null) {
          reject(new Error('expected AbortSignal'));
          return;
        }
        if (sig.aborted) {
          reject(new DOMException('The operation was aborted', 'AbortError'));
          return;
        }
        sig.addEventListener('abort', (): void => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
      return new Response('{}', { status: 200 });
    });

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
      timeoutMs: 30,
    });

    const result = await client.request('GET', '/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('timeout');
    }
  });

  it('times out when response headers arrive but reading the body stalls', async () => {
    const fetchMock: typeof fetch = vi.fn((_url, init?: RequestInit) => {
      const stallBody = async (): Promise<string> => {
        await new Promise<void>((_resolve, reject) => {
          const sig = init?.signal;
          if (sig === undefined || sig === null) {
            reject(new Error('expected AbortSignal'));
            return;
          }
          if (sig.aborted) {
            reject(new DOMException('The operation was aborted', 'AbortError'));
            return;
          }
          sig.addEventListener('abort', (): void => {
            reject(new DOMException('The operation was aborted', 'AbortError'));
          });
        });
        return '{}';
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        text: stallBody,
      } as Response);
    });

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
      timeoutMs: 30,
    });

    const result = await client.request('GET', '/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('timeout');
    }
  });

  it('maps a 200 body that fails validation to schema_mismatch', async () => {
    const fetchMock: typeof fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ notId: 'x' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 't',
      workspaceSlug: 'ws-oss',
      fetch: fetchMock,
    });

    const validator = compileValidator(IdSchema);

    const result = await client.request('GET', '/health', { schema: validator });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('uses REQUEST_TIMEOUT_MS for the abort timer', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
  });
});

type Recorded = { readonly url: string; readonly init: RequestInit };

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function recordingClient(options?: {
  readonly supervisorToken?: string;
  readonly status?: number;
}): {
  readonly client: ReturnType<typeof createApiClient>;
  readonly calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetchMock: typeof fetch = vi.fn(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: fetchInputUrl(input), init: init ?? {} });
      return Promise.resolve(
        new Response('{}', {
          status: options?.status ?? 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    },
  );
  const client = createApiClient({
    baseUrl: 'http://127.0.0.1:3000/',
    token: 'workspace-token',
    workspaceSlug: 'ws-oss',
    ...(options?.supervisorToken === undefined ? {} : { supervisorToken: options.supervisorToken }),
    fetch: fetchMock,
  });
  return { client, calls };
}

function authOf(call: Recorded | undefined): string | null {
  return new Headers(call?.init.headers).get('Authorization');
}

describe('workspace routing', () => {
  it('turns a table path into a workspace prefixed URL once', async () => {
    const { client, calls } = recordingClient();
    await client.request('GET', '/runs/{id}', { params: { id: 'run-1' } });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3000/api/v2/ws/ws-oss/runs/run-1');
    expect(client.workspaceSlug).toBe('ws-oss');
  });

  it('percent-encodes parameter values and keeps them inside one path segment', async () => {
    const { client, calls } = recordingClient();
    await client.request('GET', '/projects/{slug}', { params: { slug: 'a/b c?d' } });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3000/api/v2/ws/ws-oss/projects/a%2Fb%20c%3Fd');
  });

  it('rejects a parameter that would walk out of its segment without sending a request', async () => {
    const { client, calls } = recordingClient();
    const result = await client.request('GET', '/projects/{slug}', { params: { slug: '..' } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    const empty = await client.request('GET', '/projects/{slug}', { params: { slug: '' } });
    expect(empty.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('appends query values after the prefixed path and skips undefined ones', async () => {
    const { client, calls } = recordingClient();
    await client.request('GET', '/units', { query: { q: 'ledger', limit: 5, cursor: undefined } });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3000/api/v2/ws/ws-oss/units?q=ledger&limit=5');
  });

  it('sends the selected workspace token on workspace calls', async () => {
    const { client, calls } = recordingClient({ supervisorToken: 'default-token' });
    await client.request('GET', '/runs');
    expect(authOf(calls[0])).toBe('Bearer workspace-token');
  });

  it('refuses a path that is not an unprefixed absolute table path', async () => {
    const { client, calls } = recordingClient();
    const refused = [
      '/api/v2/ws/default/health',
      '/api/v2/ws/ws-oss/runs',
      '/api',
      'runs',
      '//example.com/runs',
      'https://example.com/runs',
      '/https://example.com',
      '/runs/../admin',
      '/runs/./x',
      '/runs?x=1',
      '/runs#frag',
      '/runs\\x',
    ];
    for (const path of refused) {
      await expect(client.request('GET', path)).rejects.toThrow();
      await expect(client.supervisor('GET', path)).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a placeholder without a value as a programmer error', async () => {
    const { client, calls } = recordingClient();
    await expect(client.request('GET', '/runs/{id}')).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('refuses a request that carries both a JSON body and a form', async () => {
    const { client, calls } = recordingClient();
    await expect(
      client.request('POST', '/ingest', { body: { a: 1 }, form: new FormData() }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('sends a multipart form without a JSON content type and adds the CSRF header', async () => {
    const { client, calls } = recordingClient();
    const form = new FormData();
    form.append('file', new Blob(['hello']), 'notes.md');
    await client.request('POST', '/ingest', { form });
    const init = calls[0]?.init;
    expect(init?.body).toBe(form);
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBeNull();
    expect(headers.get('x-ambrosio-csrf')).toBe('cli');
  });
});

describe('supervisor routing', () => {
  it('calls /api/v2 paths without a workspace prefix', async () => {
    const { client, calls } = recordingClient({ supervisorToken: 'default-token' });
    await client.supervisor('GET', '/workspaces');
    expect(calls[0]?.url).toBe('http://127.0.0.1:3000/api/v2/workspaces');
  });

  it('fills path parameters on supervisor routes', async () => {
    const { client, calls } = recordingClient({ supervisorToken: 'default-token' });
    await client.supervisor('POST', '/workspaces/{slug}/default', { params: { slug: 'team-a' } });
    expect(calls[0]?.url).toBe('http://127.0.0.1:3000/api/v2/workspaces/team-a/default');
    expect(new Headers(calls[0]?.init.headers).get('x-ambrosio-csrf')).toBe('cli');
  });

  it('sends the default workspace token and never the selected workspace token', async () => {
    const { client, calls } = recordingClient({ supervisorToken: 'default-token' });
    await client.supervisor('GET', '/workspaces');
    expect(authOf(calls[0])).toBe('Bearer default-token');
  });

  it('fails closed when no default workspace token is available', async () => {
    const { client, calls } = recordingClient();
    const result = await client.supervisor('GET', '/workspaces');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('createApiClient construction', () => {
  it('refuses a workspace slug that was not validated', () => {
    expect(() =>
      createApiClient({
        baseUrl: 'http://127.0.0.1:3000',
        token: 't',
        workspaceSlug: '../evil',
        fetch: vi.fn(),
      }),
    ).toThrow();
  });
});

describe('fillParams', () => {
  it('returns a path without placeholders unchanged', () => {
    const filled = fillParams('/runs');
    expect(filled).toEqual({ ok: true, value: '/runs' });
  });

  it('fills several placeholders and accepts numbers', () => {
    const filled = fillParams('/projects/{slug}/study/tasks/{taskId}', {
      slug: 'ledger',
      taskId: 7,
    });
    expect(filled).toEqual({ ok: true, value: '/projects/ledger/study/tasks/7' });
  });
});
