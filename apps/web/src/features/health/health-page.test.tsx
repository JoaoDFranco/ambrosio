// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the local health screen and unreachable server handling. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { HealthResponse } from '@ambrosio/schemas';

import { HEALTH_REFRESH_INTERVAL_MS, HealthPage } from './health-page';

const useHealth = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useHealth,
}));

function renderHealth(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<HealthPage />, { wrapper });
}

const okPayload: HealthResponse = {
  status: 'ok',
  schemaVersion: '1.0.0',
  checks: [
    { name: 'database', status: 'ok', detail: '<b>never html</b>' },
    { name: 'queue', status: 'degraded', detail: 'backlog 2' },
  ],
};

beforeEach(() => {
  useHealth.mockReturnValue({
    data: undefined,
    isLoading: true,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isFetching: false,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('HealthPage', () => {
  it('shows Checking… before the first payload arrives', () => {
    renderHealth();

    expect(screen.getByTestId('health-page')).toBeInTheDocument();
    expect(screen.getByTestId('health-status')).toHaveTextContent('Checking…');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders checks, plain-text detail and health test ids when data loads', () => {
    useHealth.mockReturnValue({
      data: okPayload,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
      isFetching: false,
    });

    renderHealth();

    expect(screen.getByTestId('health-status')).toHaveTextContent('All checks passing');
    expect(screen.getByTestId('health-checks')).toBeInTheDocument();
    expect(screen.getByTestId('health-check-database')).toBeInTheDocument();
    expect(screen.getByTestId('health-check-queue')).toBeInTheDocument();
    expect(screen.getByText('<b>never html</b>')).toBeInTheDocument();
  });

  it('shows Server unreachable with Retry when refetch fails after ok data was shown', async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    useHealth.mockReturnValue({
      data: okPayload,
      isLoading: false,
      isError: true,
      error: { status: 0, code: 'unavailable', title: 'unreachable' },
      refetch,
      isFetching: false,
    });

    renderHealth();

    expect(screen.getByRole('alert')).toHaveTextContent('Server unreachable');
    expect(screen.queryByText('All checks passing')).toBeNull();
    expect(screen.queryByTestId('health-checks')).toBeNull();
    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('shows Server unreachable with Retry when the health query fails', async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    useHealth.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { status: 0, code: 'unavailable', title: 'unreachable' },
      refetch,
      isFetching: false,
    });

    renderHealth();

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Server unreachable');
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('All checks passing')).toBeNull();
  });

  it('calls refetch when Refresh is clicked', async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    useHealth.mockReturnValue({
      data: okPayload,
      isLoading: false,
      isError: false,
      error: null,
      refetch,
      isFetching: false,
    });

    renderHealth();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('passes the health refresh interval to useHealth', () => {
    useHealth.mockReturnValue({
      data: okPayload,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
      isFetching: false,
    });

    renderHealth();

    expect(useHealth).toHaveBeenCalledWith({ refetchInterval: HEALTH_REFRESH_INTERVAL_MS });
  });
});
