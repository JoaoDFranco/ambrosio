// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the local models admin panel and its loopback-only endpoint check. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalModelsAdminPanel, checkEndpoint } from './local-models-admin-panel';

const useLocalModels = vi.hoisted(() => vi.fn());
const useProbeLocalRuntime = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/admin', () => ({ useLocalModels, useProbeLocalRuntime }));

const mutate = vi.fn();
const SHA = `sha256:${'a'.repeat(64)}`;

beforeEach(() => {
  useLocalModels.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      items: [
        {
          id: 'p1',
          modelId: 'qwen-small',
          runtime: 'ollama',
          weightsSha256: SHA,
          license: 'Apache-2.0',
          licenseApproved: true,
          quantization: 'q4',
        },
      ],
    },
  });
  useProbeLocalRuntime.mockReturnValue({ mutate, isPending: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('checkEndpoint', () => {
  it('accepts literal loopback addresses and absolute socket paths', () => {
    expect(checkEndpoint('http://127.0.0.1:11434')).toEqual({
      kind: 'http',
      host: '127.0.0.1',
      port: 11434,
    });
    expect(checkEndpoint('http://[::1]:8080')).toEqual({ kind: 'http', host: '::1', port: 8080 });
    expect(checkEndpoint('unix:///var/run/ollama.sock')).toEqual({
      kind: 'unix',
      path: '/var/run/ollama.sock',
    });
  });

  it('refuses host names, non-loopback addresses and relative sockets', () => {
    for (const value of [
      'http://localhost:11434',
      'http://192.168.1.5:11434',
      'https://127.0.0.1:11434',
      'http://127.0.0.1',
      'http://127.0.0.2:11434',
      'http://127.0.0.01:11434',
      'unix://relative.sock',
      'unix:///tmp/../etc/x.sock',
    ]) {
      expect(checkEndpoint(value).kind).toBe('invalid');
    }
  });
});

describe('LocalModelsAdminPanel', () => {
  it('renders a row per runtime with pinned weights and the sidecar note', () => {
    render(<LocalModelsAdminPanel />);

    for (const runtime of ['ollama', 'mlx-lm', 'llama-cpp', 'vllm']) {
      expect(screen.getByTestId(`local-runtime-${runtime}`)).toBeInTheDocument();
    }
    expect(screen.getByText('qwen-small')).toBeInTheDocument();
    expect(screen.getByText(`${SHA.slice(0, 20)}…`)).toBeInTheDocument();
    expect(screen.getByTestId('local-models-sidecar-note')).toHaveTextContent('fail closed');
  });

  it('refuses the localhost endpoint and a LAN address client-side and disables Probe', async () => {
    const user = userEvent.setup();
    render(<LocalModelsAdminPanel />);
    const input = screen.getByTestId('local-runtime-endpoint-ollama');

    await user.clear(input);
    await user.type(input, 'http://localhost:11434');
    expect(screen.getByTestId('local-runtime-probe-ollama')).toBeDisabled();
    expect(screen.getByText(/Host names, including localhost/)).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'http://192.168.1.5:11434');
    expect(screen.getByTestId('local-runtime-probe-ollama')).toBeDisabled();
    await user.click(screen.getByTestId('local-runtime-probe-ollama'));
    expect(mutate).not.toHaveBeenCalled();
  });

  it('probes with the parsed host and port and shows hardware state', async () => {
    const user = userEvent.setup();
    mutate.mockImplementation(
      (_request: unknown, options: { onSuccess: (value: unknown) => void }) => {
        options.onSuccess({
          runtime: 'ollama',
          reachable: true,
          ramGb: 32,
          vramGb: null,
          thermal: 'fair',
          power: 'ac',
        });
      },
    );
    render(<LocalModelsAdminPanel />);

    await user.click(screen.getByTestId('local-runtime-probe-ollama'));

    expect(mutate.mock.calls[0]?.[0]).toEqual({
      runtime: 'ollama',
      host: '127.0.0.1',
      port: 11434,
    });
    expect(screen.getByText('Reachable')).toBeInTheDocument();
    expect(screen.getByTestId('local-runtime-hardware-ollama')).toHaveTextContent('RAM 32 GB');
    expect(screen.getByTestId('local-runtime-hardware-ollama')).toHaveTextContent('Thermal fair');
  });

  it('renders the reason of a forbidden probe error', async () => {
    const user = userEvent.setup();
    mutate.mockImplementation(
      (_request: unknown, options: { onError: (value: unknown) => void }) => {
        options.onError({
          status: 403,
          code: 'forbidden',
          title: 'Forbidden',
          detail: 'Endpoint is not loopback.',
        });
      },
    );
    render(<LocalModelsAdminPanel />);

    await user.click(screen.getByTestId('local-runtime-probe-vllm'));

    expect(screen.getByTestId('local-runtime-error-vllm')).toHaveTextContent(
      'Endpoint is not loopback.',
    );
  });
});
