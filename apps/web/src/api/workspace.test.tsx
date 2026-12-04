// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient } from './client';

import {
  WorkspaceProvider,
  configureActiveWorkspace,
  forgetWorkspace,
  getActiveWorkspaceSlug,
  queryClientFor,
  useWorkspaceSlug,
} from './workspace';

afterEach(() => {
  forgetWorkspace('ws-oss-feature');
  forgetWorkspace('ws-oss-study');
});

function CacheProbe({ label }: { readonly label: string }): React.JSX.Element {
  const slug = useWorkspaceSlug();
  const query = useQuery({
    queryKey: ['probe'],
    queryFn: () => Promise.resolve(`${slug}:${label}`),
  });
  return <p data-testid={`probe-${label}`}>{query.data ?? 'pending'}</p>;
}

function ClientIdentity({ onClient }: { readonly onClient: (client: unknown) => void }): null {
  onClient(useQueryClient());
  return null;
}

describe('WorkspaceProvider', () => {
  it('keeps separate caches for two workspaces', async () => {
    render(
      <>
        <WorkspaceProvider slug="ws-oss-feature">
          <CacheProbe label="feature" />
        </WorkspaceProvider>
        <WorkspaceProvider slug="ws-oss-study">
          <CacheProbe label="study" />
        </WorkspaceProvider>
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('probe-feature')).toHaveTextContent('ws-oss-feature:feature');
      expect(screen.getByTestId('probe-study')).toHaveTextContent('ws-oss-study:study');
    });
    expect(queryClientFor('ws-oss-feature').getQueryData(['probe'])).toBe('ws-oss-feature:feature');
    expect(queryClientFor('ws-oss-study').getQueryData(['probe'])).toBe('ws-oss-study:study');
  });

  it('makes the provider slug the active workspace and exposes it through the hook', () => {
    render(
      <WorkspaceProvider slug="ws-oss-study">
        <CacheProbe label="study" />
      </WorkspaceProvider>,
    );

    expect(getActiveWorkspaceSlug()).toBe('ws-oss-study');
  });

  it('reuses the same query client for a slug across remounts', () => {
    const seen: unknown[] = [];
    const first = render(
      <WorkspaceProvider slug="ws-oss-feature">
        <ClientIdentity onClient={(client) => seen.push(client)} />
      </WorkspaceProvider>,
    );
    first.unmount();
    render(
      <WorkspaceProvider slug="ws-oss-feature">
        <ClientIdentity onClient={(client) => seen.push(client)} />
      </WorkspaceProvider>,
    );

    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen).size).toBe(1);
  });

  it('forgets only the cache of the named workspace', async () => {
    render(
      <>
        <WorkspaceProvider slug="ws-oss-feature">
          <CacheProbe label="feature" />
        </WorkspaceProvider>
        <WorkspaceProvider slug="ws-oss-study">
          <CacheProbe label="study" />
        </WorkspaceProvider>
      </>,
    );
    await waitFor(() => {
      expect(queryClientFor('ws-oss-study').getQueryData(['probe'])).toBe('ws-oss-study:study');
    });
    const featureClient = queryClientFor('ws-oss-feature');
    const studyClient = queryClientFor('ws-oss-study');

    forgetWorkspace('ws-oss-feature');

    expect(featureClient.getQueryData(['probe'])).toBeUndefined();
    expect(studyClient.getQueryData(['probe'])).toBe('ws-oss-study:study');
    expect(queryClientFor('ws-oss-feature')).not.toBe(featureClient);
    expect(queryClientFor('ws-oss-study')).toBe(studyClient);
  });

  it('retries a failed query against the slug it started with after the active workspace changes', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>((input) => {
      urls.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(
        urls.length === 1
          ? new Response('', { status: 503 })
          : new Response('{}', { headers: { 'content-type': 'application/json' } }),
      );
    });
    function Retrying(): React.JSX.Element {
      const slug = useWorkspaceSlug();
      const query = useQuery({
        queryKey: ['retry-probe'],
        retry: 1,
        retryDelay: 20,
        queryFn: async () => {
          const result = await createApiClient({ fetch: fetchMock, workspaceSlug: slug }).get(
            '/health',
            { responseType: 'text' },
          );
          if (!result.ok) {
            throw new Error(result.error.title);
          }
          return 'done';
        },
      });
      return <p data-testid="retry-state">{query.data ?? 'pending'}</p>;
    }
    const view = render(
      <WorkspaceProvider slug="ws-oss-feature">
        <Retrying />
      </WorkspaceProvider>,
    );
    await waitFor(() => {
      expect(urls.length).toBe(1);
    });
    configureActiveWorkspace(() => 'ws-oss-study');

    await waitFor(() => {
      expect(screen.getByTestId('retry-state')).toHaveTextContent('done');
    });
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.includes('/ws/ws-oss-feature/'))).toBe(true);
    view.unmount();
  });

  it('clears the active workspace when the provider unmounts', () => {
    const view = render(
      <WorkspaceProvider slug="ws-oss-study">
        <CacheProbe label="study" />
      </WorkspaceProvider>,
    );
    view.unmount();

    expect(getActiveWorkspaceSlug()).toBeUndefined();
  });

  it('does not retry client errors but retries server errors twice', () => {
    const client = queryClientFor('ws-oss-feature');
    const retry = client.getDefaultOptions().queries?.retry;
    expect(typeof retry).toBe('function');
    if (typeof retry === 'function') {
      const clientError = { status: 404, code: 'not_found', title: 'Not found' };
      const serverError = { status: 500, code: 'external_failed', title: 'Failed' };
      expect(retry(0, clientError as unknown as Error)).toBe(false);
      expect(retry(0, serverError as unknown as Error)).toBe(true);
      expect(retry(2, serverError as unknown as Error)).toBe(false);
    }
  });
});
