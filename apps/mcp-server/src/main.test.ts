// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import * as os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { ok } from '@ambrosio/kernel';
import { HOME_FILE_MODE } from '@ambrosio/schemas';

import {
  buildDefaultDeps,
  fetchMcpServerToggle,
  parseCliArguments,
  readSessionToken,
  runStartupGate,
  startMcpStdioServer,
} from './main.js';

function bodyText(init: RequestInit | undefined): string {
  return typeof init?.body === 'string' ? init.body : '';
}

const SESSION_ID = '018f1234-5678-7890-abcd-ef1234567890';
const BASE_URL = 'http://127.0.0.1:3000';

afterEach(() => {
  vi.restoreAllMocks();
});

async function makeHome(
  slug: string,
  token?: string,
  mode: number = HOME_FILE_MODE,
): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ambrosio-mcp-'));
  if (token !== undefined) {
    const dir = path.join(home, 'workspaces', slug);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'session-token'), `${token}\n`, { mode });
  }
  return home;
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function toggleResponse(mode: string): Response {
  return Response.json({
    items: [{ key: 'mcp.server', mode, locked: false, setByLayer: 'core' }],
  });
}

describe('command line', () => {
  it('requires a well-formed workspace slug', () => {
    expect(parseCliArguments([]).ok).toBe(false);
    expect(parseCliArguments(['--workspace']).ok).toBe(false);
    expect(parseCliArguments(['--workspace', 'A']).ok).toBe(false);
    expect(parseCliArguments(['--workspace', '-bad']).ok).toBe(false);
    expect(parseCliArguments(['--workspace', 'x'.repeat(32)]).ok).toBe(false);
    expect(parseCliArguments(['--workspace', 'acme', '--workspace', 'other']).ok).toBe(false);
    expect(parseCliArguments(['--workspace', 'acme'])).toEqual(
      ok({ workspaceSlug: 'acme', apiPort: null }),
    );
    expect(parseCliArguments(['--workspace=acme', '--api-port', '4123'])).toEqual(
      ok({ workspaceSlug: 'acme', apiPort: 4123 }),
    );
  });

  it('rejects an out-of-range or non-numeric api port', () => {
    for (const port of ['0', '65536', 'abc', '12.5', '-1']) {
      expect(parseCliArguments(['--workspace', 'acme', '--api-port', port]).ok).toBe(false);
    }
  });

  it('exits 2 without touching the network or the transport when --workspace is missing', async () => {
    const stderr: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const createTransport = vi.fn(() => {
      throw new Error('transport should not be created');
    });
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: [],
        env: {},
        fetch: fetchMock,
        writeStderr: (line) => {
          stderr.push(line);
        },
        createTransport,
      }),
    );
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error).toBe(2);
    }
    expect(stderr.join('\n')).toContain('--workspace');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('exits 2 when the workspace slug is invalid', async () => {
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: ['--workspace', 'Not A Slug'],
        env: {},
        writeStderr: () => undefined,
      }),
    );
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error).toBe(2);
    }
  });
});

describe('credential and base URL', () => {
  it('uses the run token and never reads the token file when AMBROSIO_RUN_TOKEN is set', async () => {
    const home = await makeHome('acme', 'owner-token', 0o644);
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on')));
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: {
          AMBROSIO_HOME: home,
          AMBROSIO_API_BASE_URL: BASE_URL,
          AMBROSIO_RUN_TOKEN: 'run-token-value',
        },
        fetch: fetchMock,
      }),
    );
    expect(gate.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(urlOf(url as Parameters<typeof fetch>[0])).toBe(`${BASE_URL}/api/v2/ws/acme/toggles`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer run-token-value');
  });

  it('reads the workspace session token when no run token is set', async () => {
    const home = await makeHome('acme', 'owner-token');
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on')));
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_HOME: home, AMBROSIO_API_BASE_URL: BASE_URL },
        fetch: fetchMock,
      }),
    );
    expect(gate).toEqual(ok({ baseUrl: BASE_URL, workspaceSlug: 'acme', token: 'owner-token' }));
    const init = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer owner-token');
  });

  it('does not read another workspace token', async () => {
    const home = await makeHome('other', 'other-token');
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on')));
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_HOME: home, AMBROSIO_API_BASE_URL: BASE_URL },
        fetch: fetchMock,
      }),
    );
    expect(gate.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes the loopback port from --api-port', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on')));
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme', '--api-port', '4555'],
        env: { AMBROSIO_RUN_TOKEN: 'run-token-value' },
        fetch: fetchMock,
      }),
    );
    expect(gate.ok).toBe(true);
    expect(urlOf(fetchMock.mock.calls[0]?.[0] as Parameters<typeof fetch>[0])).toBe(
      'http://127.0.0.1:4555/api/v2/ws/acme/toggles',
    );
  });

  it('refuses a non-loopback base URL without fetching', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on')));
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_API_BASE_URL: 'http://example.com:3000', AMBROSIO_RUN_TOKEN: 't' },
        fetch: fetchMock,
      }),
    );
    expect(gate.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to start when the mcp.server toggle is off', async () => {
    const stderr: string[] = [];
    const createTransport = vi.fn(() => {
      throw new Error('transport should not be created');
    });
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_API_BASE_URL: BASE_URL, AMBROSIO_RUN_TOKEN: 't' },
        fetch: vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('off'))),
        writeStderr: (line) => {
          stderr.push(line);
        },
        createTransport,
      }),
    );
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error).toBe(1);
    }
    expect(stderr.some((line) => line.includes('toggle'))).toBe(true);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('refuses to start when the API is unreachable', async () => {
    const gate = await runStartupGate(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_API_BASE_URL: BASE_URL, AMBROSIO_RUN_TOKEN: 't' },
        fetch: vi.fn<typeof fetch>(() => Promise.reject(new Error('network down'))),
      }),
    );
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.error.message).toMatch(/reach|timed out/);
    }
  });

  it('accepts locked_on as an enabled toggle', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('locked_on')));
    expect(await fetchMcpServerToggle(fetchMock, BASE_URL, 'acme', 'token')).toEqual(ok(true));
  });
});

describe('readSessionToken hardening', () => {
  it('rejects a world-readable token file and a symlinked token', async () => {
    const readable = await makeHome('acme', 'readable', 0o644);
    expect((await readSessionToken(readable, 'acme')).ok).toBe(false);

    const home = await makeHome('acme');
    const dir = path.join(home, 'workspaces', 'acme');
    await fs.mkdir(dir, { recursive: true });
    const real = path.join(home, 'real-token');
    await fs.writeFile(real, 'secret\n', { mode: HOME_FILE_MODE });
    await fs.symlink(real, path.join(dir, 'session-token'));
    expect((await readSessionToken(home, 'acme')).ok).toBe(false);
  });
});

describe('stdio lifecycle', () => {
  it('calls the workspace mcp-calls route with the run token and a per-process session id', async () => {
    const home = await makeHome('acme', 'owner-token');
    const calls: { url: string; auth: string | null; body: unknown }[] = [];
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = urlOf(input);
      if (url.endsWith('/toggles')) {
        return Promise.resolve(toggleResponse('on'));
      }
      calls.push({
        url,
        auth: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(bodyText(init)),
      });
      return Promise.resolve(
        Response.json({
          result: {
            block: 'text',
            tier: 'core',
            provenance: [],
            citations: [{ unitKey: 'u', rev: 1, brain: 'team' }],
          },
        }),
      );
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: {
          AMBROSIO_HOME: home,
          AMBROSIO_API_BASE_URL: BASE_URL,
          AMBROSIO_RUN_TOKEN: 'run-token-value',
        },
        newSessionId: () => SESSION_ID,
        fetch: fetchMock,
        logger: () => undefined,
        writeStderr: () => undefined,
        stdin,
        createTransport: () => new StdioServerTransport(stdin, stdout),
      }),
    );
    expect(started.ok).toBe(true);
    const send = (message: unknown): void => {
      stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_unit', arguments: { key: 'brain/unit-one' } },
    });
    await vi.waitFor(() => {
      expect(output.split('\n').filter((line) => line.length > 0)).toHaveLength(2);
    });
    expect(calls).toEqual([
      {
        url: `${BASE_URL}/api/v2/ws/acme/mcp-calls`,
        auth: 'Bearer run-token-value',
        body: { tool: 'get_unit', arguments: { key: 'brain/unit-one' }, sessionId: SESSION_ID },
      },
    ]);
    if (started.ok) {
      await started.value.shutdown();
    }
  });

  it('closes once without unhandled rejections or stdout output when stdin ends', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const sigtermListeners = process.listenerCount('SIGTERM');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdoutChunks: string[] = [];
    stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk.toString('utf8'));
    });
    const stderr: string[] = [];
    const transport = new StdioServerTransport(stdin, stdout);
    const closeSpy = vi.spyOn(transport, 'close');
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_API_BASE_URL: BASE_URL, AMBROSIO_RUN_TOKEN: 't' },
        fetch: vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on'))),
        logger: () => undefined,
        writeStderr: (line) => {
          stderr.push(line);
        },
        stdin,
        createTransport: () => transport,
      }),
    );
    expect(started.ok).toBe(true);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermListeners + 1);

    stdin.end();
    await vi.waitFor(() => {
      expect(closeSpy).toHaveBeenCalled();
    });
    if (started.ok) {
      await started.value.shutdown();
    }
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandled);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
    expect(stderr).toEqual([]);
    expect(stdoutChunks).toEqual([]);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermListeners);
    expect(stdin.listenerCount('end')).toBe(0);
    expect(stdin.listenerCount('close')).toBe(0);
  });

  it('opens no listening socket while starting and stopping', async () => {
    const httpServer = vi.spyOn(http, 'createServer');
    const netServer = vi.spyOn(net, 'createServer');
    const stdin = new PassThrough();
    const started = await startMcpStdioServer(
      buildDefaultDeps({
        argv: ['--workspace', 'acme'],
        env: { AMBROSIO_API_BASE_URL: BASE_URL, AMBROSIO_RUN_TOKEN: 't' },
        fetch: vi.fn<typeof fetch>(() => Promise.resolve(toggleResponse('on'))),
        logger: () => undefined,
        writeStderr: () => undefined,
        stdin,
        createTransport: () => new StdioServerTransport(stdin, new PassThrough()),
      }),
    );
    expect(started.ok).toBe(true);
    if (started.ok) {
      await started.value.shutdown();
    }
    expect(httpServer).not.toHaveBeenCalled();
    expect(netServer).not.toHaveBeenCalled();
  });

  it('contains no server construction or listening in the process sources', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = (await fs.readdir(dir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const source = await fs.readFile(path.join(dir, name), 'utf8');
      expect(source, name).not.toMatch(/createServer|node:http|node:net|\.listen\(/);
    }
  });
});
