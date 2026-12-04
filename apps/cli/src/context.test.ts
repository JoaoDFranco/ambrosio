// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createCliContext, type CliContext } from './context.js';

type Harness = {
  readonly ctx: CliContext;
  readonly home: string;
  readonly fetchMock: ReturnType<typeof vi.fn>;
};

async function writeWorkspaceToken(home: string, slug: string, token: string): Promise<string> {
  const dir = path.join(home, 'workspaces', slug);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'session-token');
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return file;
}

async function harness(token: string, env: NodeJS.ProcessEnv = {}): Promise<Harness> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'amb-cli-ctx-'));
  await writeWorkspaceToken(home, 'default', token);
  const fetchMock = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
  );
  const ctx = createCliContext({
    env: { AMBROSIO_HOME: home, ...env },
    osHomeDir: '/tmp/unused-home',
    stdout: { write: (): void => {} },
    stderr: { write: (): void => {} },
    isTty: false,
    fetch: fetchMock,
    exec: () => Promise.reject(new Error('exec not stubbed')),
    now: { now: () => new Date('2026-01-01T00:00:00.000Z') },
  });
  return { ctx, home, fetchMock };
}

async function callPing(ctx: CliContext): Promise<void> {
  const clientResult = await ctx.client();
  expect(clientResult.ok).toBe(true);
  if (clientResult.ok) {
    await clientResult.value.request('GET', '/ping');
  }
}

function lastRequest(fetchMock: Harness['fetchMock']): { url: string; auth: string } {
  const call = fetchMock.mock.calls.at(-1) as unknown as [
    string,
    { headers: Record<string, string> },
  ];
  return { url: call[0], auth: call[1].headers['Authorization'] ?? '' };
}

describe('createCliContext client', () => {
  it('sends the session token as a Bearer header to the default loopback server', async () => {
    const { ctx, fetchMock } = await harness('tok-one');
    await callPing(ctx);
    const req = lastRequest(fetchMock);
    expect(req.auth).toBe('Bearer tok-one');
    expect(req.url.startsWith('http://127.0.0.1:')).toBe(true);
  });

  it('reuses one client and one token read until the globals change', async () => {
    const { ctx, home, fetchMock } = await harness('tok-one');
    const first = await ctx.client();
    const second = await ctx.client();
    expect(first.ok && second.ok && first.value === second.value).toBe(true);

    await writeWorkspaceToken(home, 'default', 'tok-two');
    await callPing(ctx);
    expect(lastRequest(fetchMock).auth).toBe('Bearer tok-one');
  });

  it('builds a new client with the new server and token after configure', async () => {
    const { ctx, home, fetchMock } = await harness('tok-one');
    await callPing(ctx);
    const before = await ctx.client();

    await writeWorkspaceToken(home, 'default', 'tok-two');
    ctx.configure({ json: false, server: 'http://127.0.0.1:5999' });
    const after = await ctx.client();
    expect(before.ok && after.ok && before.value !== after.value).toBe(true);

    await callPing(ctx);
    const req = lastRequest(fetchMock);
    expect(req.url.startsWith('http://127.0.0.1:5999/')).toBe(true);
    expect(req.auth).toBe('Bearer tok-two');
  });

  it('returns forbidden for a non-loopback server flag and never sends a request', async () => {
    const { ctx, fetchMock } = await harness('tok-one');
    ctx.configure({ json: false, server: 'http://example.com:4000' });
    const result = await ctx.client();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns unavailable when the session token file is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-cli-ctx-'));
    const ctx = createCliContext({
      env: { AMBROSIO_HOME: home },
      osHomeDir: '/tmp/unused-home',
      stdout: { write: (): void => {} },
      stderr: { write: (): void => {} },
      isTty: false,
      fetch: vi.fn(),
      exec: () => Promise.reject(new Error('exec not stubbed')),
      now: { now: () => new Date('2026-01-01T00:00:00.000Z') },
    });
    const result = await ctx.client();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });
});

describe('createCliContext workspace selection', () => {
  it('routes requests to the default workspace of the home config when nothing selects another', async () => {
    const { ctx, fetchMock } = await harness('tok-default');
    await callPing(ctx);
    expect(lastRequest(fetchMock).url).toBe('http://127.0.0.1:3000/api/v2/ws/default/ping');
  });

  it('routes requests to the workspace named by the flag and sends that workspace token', async () => {
    const { ctx, home, fetchMock } = await harness('tok-default');
    await writeWorkspaceToken(home, 'team-a', 'tok-team-a');
    ctx.configure({ json: false, workspace: 'team-a' });
    await callPing(ctx);
    const req = lastRequest(fetchMock);
    expect(req.url).toContain('/api/v2/ws/team-a/ping');
    expect(req.auth).toBe('Bearer tok-team-a');
  });

  it('prefers the flag over the AMBROSIO_WORKSPACE environment variable', async () => {
    const { ctx, home, fetchMock } = await harness('tok-default', {
      AMBROSIO_WORKSPACE: 'from-env',
    });
    await writeWorkspaceToken(home, 'from-env', 'tok-env');
    await writeWorkspaceToken(home, 'from-flag', 'tok-flag');
    await callPing(ctx);
    expect(lastRequest(fetchMock).url).toContain('/ws/from-env/');
    ctx.configure({ json: false, workspace: 'from-flag' });
    await callPing(ctx);
    expect(lastRequest(fetchMock).url).toContain('/ws/from-flag/');
  });

  it('sends the default workspace token on supervisor calls while another workspace is selected', async () => {
    const { ctx, home, fetchMock } = await harness('tok-default');
    await writeWorkspaceToken(home, 'team-a', 'tok-team-a');
    ctx.configure({ json: false, workspace: 'team-a' });
    const client = await ctx.client();
    expect(client.ok).toBe(true);
    if (client.ok) {
      await client.value.supervisor('GET', '/workspaces');
    }
    const req = lastRequest(fetchMock);
    expect(req.url).toBe('http://127.0.0.1:3000/api/v2/workspaces');
    expect(req.auth).toBe('Bearer tok-default');
  });

  it('still serves workspace calls when only the selected workspace holds a token', async () => {
    const { ctx, home, fetchMock } = await harness('tok-default');
    await rm(path.join(home, 'workspaces', 'default'), { recursive: true });
    await writeWorkspaceToken(home, 'team-a', 'tok-team-a');
    ctx.configure({ json: false, workspace: 'team-a' });
    await callPing(ctx);
    expect(lastRequest(fetchMock).auth).toBe('Bearer tok-team-a');
    const client = await ctx.client();
    expect(client.ok).toBe(true);
    if (client.ok) {
      const result = await client.value.supervisor('GET', '/workspaces');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unavailable');
      }
    }
  });

  it('refuses an invalid workspace slug without sending a request', async () => {
    const { ctx, fetchMock } = await harness('tok-default');
    ctx.configure({ json: false, workspace: '../evil' });
    const client = await ctx.client();
    expect(client.ok).toBe(false);
    if (!client.ok) {
      expect(client.error.code).toBe('validation_failed');
    }
    const workspace = await ctx.workspace();
    expect(workspace.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves the workspace slug for commands that do not call the API', async () => {
    const { ctx } = await harness('tok-default');
    const first = await ctx.workspace();
    expect(first).toEqual({ ok: true, value: 'default' });
    ctx.configure({ json: false, workspace: 'team-a' });
    const second = await ctx.workspace();
    expect(second).toEqual({ ok: true, value: 'team-a' });
  });
});

describe('createCliContext config and configure', () => {
  it('returns schema defaults from config() when no config file exists', async () => {
    const { ctx } = await harness('tok-one');
    const result = await ctx.config();
    expect(result.ok).toBe(true);
  });

  it('switches output to json mode after configure', async () => {
    const chunks: string[] = [];
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-cli-ctx-'));
    const ctx = createCliContext({
      env: { AMBROSIO_HOME: home },
      osHomeDir: '/tmp/unused-home',
      stdout: {
        write: (c: string): void => {
          chunks.push(c);
        },
      },
      stderr: { write: (): void => {} },
      isTty: false,
      fetch: vi.fn(),
      exec: () => Promise.reject(new Error('exec not stubbed')),
      now: { now: () => new Date('2026-01-01T00:00:00.000Z') },
    });
    ctx.output.success({ a: 1 }, () => 'human');
    ctx.configure({ json: true });
    ctx.output.success({ a: 1 }, () => 'human');
    expect(chunks).toEqual(['human\n', '{"a":1}\n']);
  });
});
