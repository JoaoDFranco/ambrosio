// SPDX-License-Identifier: Apache-2.0
/** Deterministic fetch stub for console tests: no network, JSON responses only. */

import { vi } from 'vitest';

export type StubWorkspace = {
  readonly slug: string;
  readonly displayName: string;
  readonly isDefault: boolean;
};

export type ApiStubOptions = {
  readonly workspaces?: readonly StubWorkspace[];
  readonly workspacesStatus?: number;
  readonly sessionStatus?: number;
  readonly hangOn?: (url: string) => boolean;
};

export type RecordedCall = {
  readonly url: string;
  readonly method: string;
  readonly body: string | undefined;
};

const PROBLEM_TITLES: Readonly<Record<number, string>> = {
  401: 'Authentication required',
  403: 'Workspace mismatch',
  404: 'Not found',
  500: 'Server error',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
}

export function problemResponse(status: number): Response {
  return jsonResponse(
    {
      type: 'about:blank',
      title: PROBLEM_TITLES[status] ?? 'Request failed',
      status,
      code: status === 401 ? 'forbidden' : status === 403 ? 'workspace_mismatch' : 'not_found',
    },
    status,
  );
}

/** Installs a global fetch that serves the workspace list and session exchange; all else is 404. */
export function installApiStub(options: ApiStubOptions = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const workspaces = options.workspaces ?? [
    { slug: 'default', displayName: 'Default', isDefault: true },
  ];
  const stub = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, 'http://127.0.0.1:3000').pathname;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url: path, method: init?.method ?? 'GET', body });
    if (options.hangOn?.(path) === true) {
      return new Promise<Response>(() => undefined);
    }
    if (path === '/api/v2/workspaces') {
      if (options.workspacesStatus !== undefined && options.workspacesStatus >= 400) {
        return Promise.resolve(problemResponse(options.workspacesStatus));
      }
      return Promise.resolve(
        jsonResponse({
          items: workspaces.map((workspace) => ({
            ...workspace,
            state: 'active',
            repoCount: 0,
          })),
        }),
      );
    }
    if (path.endsWith('/session')) {
      const status = options.sessionStatus ?? 200;
      return Promise.resolve(
        status >= 400
          ? problemResponse(status)
          : jsonResponse({ actor: 'tester', expiresAt: '2030-01-01T00:00:00.000Z' }),
      );
    }
    return Promise.resolve(problemResponse(404));
  };
  vi.stubGlobal('fetch', vi.fn(stub));
  return calls;
}
