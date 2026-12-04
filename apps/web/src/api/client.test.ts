// SPDX-License-Identifier: Apache-2.0
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  HealthResponse,
  WORKSPACE_SUPERVISOR_ROUTES,
} from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  API_BASE,
  SUPERVISOR_API_BASE,
  apiBaseFor,
  apiPath,
  configureCsrf,
  createApiClient,
  createSupervisorClient,
  exchangeSession,
  resolveApiPath,
} from './client';
import { isApprovalRequired } from './errors';
import { configureActiveWorkspace } from './workspace';

const FEATURE_SLUG = 'ws-oss-feature';

beforeEach(() => {
  configureActiveWorkspace(() => FEATURE_SLUG);
});

afterEach(() => {
  configureActiveWorkspace(() => undefined);
  configureCsrf(() => CSRF_HEADER_VALUE);
});

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'content-type': 'application/json' } });
}

describe('createApiClient', () => {
  it('sends the CSRF header and same-origin credentials on mutations but not on GET', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          { ok: true },
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const client = createApiClient({ fetch: fetchMock });

    await client.get('/health');
    await client.post('/settings', { body: { theme: 'dark' } });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const getCall = fetchMock.mock.calls[0];
    const getInit = getCall?.[1];
    expect(getInit?.credentials).toBe('same-origin');
    expect(new Headers(getInit?.headers).get(CSRF_HEADER_NAME)).toBeNull();

    const postCall = fetchMock.mock.calls[1];
    const postInit = postCall?.[1];
    expect(postInit?.credentials).toBe('same-origin');
    expect(new Headers(postInit?.headers).get(CSRF_HEADER_NAME)).toBe('csrf-token');
    expect(new Headers(postInit?.headers).get('Accept')).toBe('application/json');
    expect(new Headers(postInit?.headers).get('Content-Type')).toBe('application/json');
  });

  it('does not send a mutation without a CSRF token and returns forbidden', async () => {
    configureCsrf(() => undefined);
    const fetchMock = vi.fn();
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.post('/settings', { body: { theme: 'dark' } });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('maps problem+json approval_required and non-JSON 500 to external_failed', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Approval required',
            status: 409,
            code: 'approval_required',
          }),
          {
            status: 409,
            headers: { 'content-type': 'application/problem+json' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response('not json', {
          status: 500,
          headers: { 'content-type': 'text/plain' },
        }),
      );
    const client = createApiClient({ fetch: fetchMock });

    const approvalResult = await client.post('/outbox/id/send');
    expect(approvalResult.ok).toBe(false);
    if (!approvalResult.ok) {
      expect(isApprovalRequired(approvalResult.error)).toBe(true);
    }

    const externalResult = await client.get('/health');
    expect(externalResult.ok).toBe(false);
    if (!externalResult.ok) {
      expect(externalResult.error.code).toBe('external_failed');
      expect(externalResult.error.status).toBe(500);
    }
  });

  it('returns schema_mismatch for invalid response data and rejects absolute URLs', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          { wrong: true },
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const client = createApiClient({ fetch: fetchMock });

    const mismatch = await client.get('/health', { schema: HealthResponse });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('schema_mismatch');
    }

    const absolute = await client.get('https://example.com/health');
    expect(absolute.ok).toBe(false);
    if (!absolute.ok) {
      expect(absolute.error.code).toBe('validation_failed');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('merges approvalId into the JSON body on mutations', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const client = createApiClient({ fetch: fetchMock });

    await client.post('/outbox/id/send', {
      body: { note: 'go' },
      approvalId: 'appr-1',
    });

    const init = fetchMock.mock.calls[0]?.[1];
    expect(typeof init?.body).toBe('string');
    expect(JSON.parse(init?.body as string)).toEqual({ note: 'go', approvalId: 'appr-1' });
  });

  it('encodes path parameters through apiPath', () => {
    expect(apiPath('/runs/{id}/events', { id: 'a/b' })).toBe('/runs/a%2Fb/events');
  });

  it('maps 401 responses to forbidden with sessionExpired', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.get('/settings');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
      expect(result.error.sessionExpired).toBe(true);
    }
  });

  it('maps network failures to unavailable', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('Failed to fetch')));
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.get('/health');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('sends multipart FormData without a JSON Content-Type', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          { id: 'ing-1', status: 'running', startedAt: '2026-01-01T00:00:00Z' },
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const client = createApiClient({ fetch: fetchMock });
    const formData = new FormData();
    formData.append('file', new Blob(['hello']), 'doc.pdf');
    formData.append('note', 'scan');

    await client.post('/ingest', { formData });

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.body).toBeInstanceOf(FormData);
    expect(new Headers(init?.headers).get('Content-Type')).toBeNull();
    expect(new Headers(init?.headers).get(CSRF_HEADER_NAME)).toBe('csrf-token');
  });

  it('returns text/html bodies when responseType is text', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response('<p>explainer</p>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    );
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.get('/explainers/id/export.html', { responseType: 'text' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe('<p>explainer</p>');
    }
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Accept')).toContain('text/html');
  });

  it('resolves 204 responses to ok without schema validation', async () => {
    configureCsrf(() => 'csrf-token');
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.delete('/settings', { schema: HealthResponse });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBeUndefined();
    }
  });
});

describe('workspace scoping', () => {
  it('resolves every method under the active workspace path', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock });

    await client.get('/health');
    await client.post('/settings', { body: { theme: 'dark' } });
    await client.put('/settings', { body: { theme: 'dark' } });
    await client.patch('/settings', { body: { theme: 'dark' } });
    await client.delete('/settings');

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v2/ws/ws-oss-feature/health',
      '/api/v2/ws/ws-oss-feature/settings',
      '/api/v2/ws/ws-oss-feature/settings',
      '/api/v2/ws/ws-oss-feature/settings',
      '/api/v2/ws/ws-oss-feature/settings',
    ]);
  });

  it('prefers an explicit workspace slug over the active one', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock, workspaceSlug: 'ws-oss-study' });

    await client.get('/health');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v2/ws/ws-oss-study/health');
  });

  it('refuses absolute api paths and other workspace prefixes without sending anything', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock });

    for (const path of ['/api/v3/x', '/api/v2/ws/other/x', '/api', 'api/v3/x']) {
      const result = await client.get(path);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses dot segments, including encoded ones', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock });

    for (const path of ['/a/../b', '/a/./b', '/a/%2e%2e/b', '/a/%2E/b', '/a/%2e%2E/b']) {
      const result = await client.get(path);
      expect(result.ok).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed with workspace_required and zero fetch calls when no workspace is active', async () => {
    configureActiveWorkspace(() => undefined);
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock });

    const results = [
      await client.get('/health'),
      await client.post('/settings', { body: {} }),
      await client.put('/settings', { body: {} }),
      await client.patch('/settings', { body: {} }),
      await client.delete('/settings'),
    ];

    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('workspace_required');
        expect(result.error.status).toBe(0);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a 403 workspace_mismatch problem to an error with that code', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Workspace mismatch',
            status: 403,
            code: 'workspace_mismatch',
          }),
          { status: 403, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    );
    const client = createApiClient({ fetch: fetchMock });

    const result = await client.get('/health');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('workspace_mismatch');
      expect(result.error.status).toBe(403);
    }
  });

  it('exposes the base templates and rejects malformed slugs', () => {
    expect(API_BASE).toBe('/api/v2/ws/:slug');
    expect(SUPERVISOR_API_BASE).toBe('/api/v2');
    expect(apiBaseFor('ws-oss-feature')).toBe('/api/v2/ws/ws-oss-feature');
    expect(() => apiBaseFor('Bad Slug')).toThrow();
    expect(() => apiBaseFor('a')).toThrow();
    const result = resolveApiPath('/health', '../x');
    expect(result.ok).toBe(false);
  });
});

describe('createSupervisorClient', () => {
  it('reaches the workspace registry routes under the supervisor base', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ items: [] })));
    const client = createSupervisorClient({ fetch: fetchMock });

    await client.get('/workspaces');
    await client.get('/workspaces/ws-oss-study');
    await client.post('/workspaces/ws-oss-study/hibernate');

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v2/workspaces',
      '/api/v2/workspaces/ws-oss-study',
      '/api/v2/workspaces/ws-oss-study/hibernate',
    ]);
    expect(WORKSPACE_SUPERVISOR_ROUTES.length).toBeGreaterThan(0);
  });

  it('refuses paths that are not supervisor routes', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ items: [] })));
    const client = createSupervisorClient({ fetch: fetchMock });

    for (const path of [
      '/health',
      '/projects',
      '/ws/ws-oss-feature/health',
      '/api/v3/workspaces',
    ]) {
      const result = await client.get(path);
      expect(result.ok).toBe(false);
    }
    const wrongMethod = await client.delete('/workspaces');
    expect(wrongMethod.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('exchangeSession', () => {
  it('posts the token to the workspace session path with same-origin credentials', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(jsonResponse({ actor: 'local-user', expiresAt: '2026-01-01T12:00:00.000Z' })),
    );

    const result = await exchangeSession('ws-oss-feature', 'one-time-token', { fetch: fetchMock });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.actor).toBe('local-user');
    }
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v2/ws/ws-oss-feature/session');
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.parse(init?.body as string)).toEqual({ token: 'one-time-token' });
    expect(new Headers(init?.headers).get(CSRF_HEADER_NAME)).toBe(CSRF_HEADER_VALUE);
  });

  it('works without an active workspace because the slug is explicit', async () => {
    configureActiveWorkspace(() => undefined);
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(jsonResponse({ actor: 'local-user', expiresAt: '2026-01-01T12:00:00.000Z' })),
    );

    const result = await exchangeSession('ws-oss-study', 'token', { fetch: fetchMock });

    expect(result.ok).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v2/ws/ws-oss-study/session');
  });
});

describe('default CSRF provider', () => {
  it('sends the constant header value on mutations when nothing is configured', async () => {
    configureCsrf(() => CSRF_HEADER_VALUE);
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ ok: true })));
    const client = createApiClient({ fetch: fetchMock });

    await client.post('/settings', { body: { theme: 'dark' } });

    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get(CSRF_HEADER_NAME)).toBe(
      'same-origin',
    );
  });
});
