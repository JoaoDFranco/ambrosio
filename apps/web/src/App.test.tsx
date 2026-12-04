// SPDX-License-Identifier: Apache-2.0
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App, appQueryClient, shouldRetryQuery } from './App';
import type { ApiError } from './api/errors';
import { installApiStub } from './test/api-stub';

const TOKEN = `default.${'A'.repeat(43)}`;

function problem(status: number): ApiError {
  return { status, code: 'not_found', title: 'Problem' };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  appQueryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('session bootstrap', () => {
  it('exchanges the fragment token through the session call and scrubs the fragment', async () => {
    const calls = installApiStub();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.history.replaceState(null, '', `/#token=${TOKEN}`);
    replaceState.mockClear();

    render(<App />);
    await screen.findByTestId('app-shell');

    const exchange = calls.filter((call) => call.url.endsWith('/session'));
    expect(exchange).toHaveLength(1);
    expect(exchange[0]?.method).toBe('POST');
    expect(exchange[0]?.url).toBe('/api/v2/ws/default/session');
    expect(JSON.parse(exchange[0]?.body ?? '{}')).toEqual({ token: TOKEN });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(window.location.hash).toBe('');
    expect(JSON.stringify(setItem.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(TOKEN);
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(TOKEN);
    expect(
      JSON.stringify(
        appQueryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.state),
      ),
    ).not.toContain(TOKEN);
  });

  it('scrubs the fragment when the exchange fails and asks for a new session', async () => {
    installApiStub({ sessionStatus: 401 });
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.history.replaceState(null, '', `/?tab=1#token=${TOKEN}`);
    replaceState.mockClear();

    render(<App />);
    const alert = await screen.findByTestId('session-required');

    expect(alert).toHaveTextContent('Session required');
    expect(alert).toHaveTextContent('ambrosio open');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?tab=1');
    expect(window.location.hash).toBe('');
    expect(screen.queryByTestId('app-shell')).toBeNull();
  });

  it('clears the fragment before the exchange answers and skips the workspace list', async () => {
    const calls = installApiStub({ hangOn: (url) => url.endsWith('/session') });
    window.history.replaceState(null, '', `/#token=${TOKEN}`);

    render(<App />);

    expect(window.location.hash).toBe('');
    await waitFor(() => {
      expect(calls.some((call) => call.url.endsWith('/session'))).toBe(true);
    });
    expect(screen.getByTestId('session-pending')).toBeInTheDocument();
    expect(calls.some((call) => call.url === '/api/v2/workspaces')).toBe(false);
  });

  it('exchanges against the workspace named by the token', async () => {
    const calls = installApiStub({
      workspaces: [{ slug: 'team-a', displayName: 'Team A', isDefault: true }],
    });
    window.history.replaceState(null, '', `/#token=team-a.${'B'.repeat(43)}`);
    render(<App />);
    await screen.findByTestId('app-shell');
    expect(calls.find((call) => call.url.endsWith('/session'))?.url).toBe(
      '/api/v2/ws/team-a/session',
    );
  });

  it('asks for a new session when the token is malformed', async () => {
    const calls = installApiStub();
    window.history.replaceState(null, '', '/#token=not-a-token');
    render(<App />);
    await screen.findByTestId('session-required');
    expect(calls).toHaveLength(0);
    expect(window.location.hash).toBe('');
  });

  it('shows Session required when the exchange reports a workspace mismatch', async () => {
    installApiStub({ sessionStatus: 403 });
    window.history.replaceState(null, '', `/#token=${TOKEN}`);
    render(<App />);
    expect(await screen.findByTestId('session-required')).toBeInTheDocument();
  });

  it('shows Session required when the workspace list answers 401', async () => {
    installApiStub({ workspacesStatus: 401 });
    render(<App />);
    expect(await screen.findByText('Session required')).toBeInTheDocument();
  });

  it('shows a busy skeleton while the session is pending', () => {
    installApiStub({ hangOn: () => true });
    render(<App />);
    expect(screen.getByTestId('session-pending')).toHaveAttribute('aria-busy', 'true');
  });

  it('offers Retry after a network failure', async () => {
    const failing = vi.fn(() => Promise.reject(new TypeError('network down')));
    vi.stubGlobal('fetch', failing);
    render(<App />);
    expect(await screen.findByTestId('session-error')).toBeInTheDocument();

    installApiStub();
    screen.getByRole('button', { name: 'Retry' }).click();
    await waitFor(() => {
      expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    });
  });
});

describe('query client retry policy', () => {
  it('does not retry problem responses with 4xx status', () => {
    expect(shouldRetryQuery(0, problem(400))).toBe(false);
    expect(shouldRetryQuery(0, problem(404))).toBe(false);
    expect(shouldRetryQuery(0, problem(499))).toBe(false);
  });

  it('stops after two retries for server and transport failures', () => {
    expect(shouldRetryQuery(0, problem(500))).toBe(true);
    expect(shouldRetryQuery(1, problem(503))).toBe(true);
    expect(shouldRetryQuery(2, problem(500))).toBe(false);
    expect(shouldRetryQuery(1, new Error('offline'))).toBe(true);
    expect(shouldRetryQuery(2, new Error('offline'))).toBe(false);
  });
});
