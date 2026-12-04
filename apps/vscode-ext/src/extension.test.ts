// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appError } from '@ambrosio/kernel';
import type { HoverCodeExplainerPayload } from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activate, tokenSecretKey } from './extension';
import {
  computeGutterPills,
  createAmbrosioClient,
  type FetchLike,
  HoverCache,
  parseLoopbackServerUrl,
  parseUnifiedDiffHunks,
  renderHoverMarkdown,
  type HoverTarget,
} from './hover-and-gutter-provider';
import { createFakeDocument, fake, MarkdownString, Position, Uri } from '../test/vscode-fake';

const SOURCE = 'export function greet(name) {\n  return name;\n}\n';
const FILE = '/work/repo/src/greet.ts';

const PAYLOAD: HoverCodeExplainerPayload = {
  repoSlug: 'repo',
  filePath: 'src/greet.ts',
  blobSha: 'blob-1',
  astNodeRange: { startLine: 0, startCol: 16, endLine: 0, endCol: 21 },
  symbol: 'greet',
  latencyMs: 4,
  what: {
    summarySte100: 'Returns the name it is given.',
    signature: 'greet(name)',
    microExample: 'greet("a")',
    docRefs: [],
  },
  why: {
    governingUnits: [],
    callers: ['main'],
    callees: [],
    blastRadiusSummary: 'Used by one caller.',
  },
  actions: { canSteerPatch: false, canLockAsPreference: true },
};

function target(overrides: Partial<HoverTarget> = {}): HoverTarget {
  return {
    repoSlug: 'repo',
    filePath: 'src/greet.ts',
    blobSha: 'blob-1',
    line: 0,
    character: 18,
    startByte: 16,
    endByte: 21,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function secretsFake(): {
  store: Map<string, string>;
  api: {
    get: (key: string) => Promise<string | undefined>;
    store: (key: string, value: string) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
} {
  const store = new Map<string, string>();
  return {
    store,
    api: {
      get: (key) => Promise.resolve(store.get(key)),
      store: (key, value) => {
        store.set(key, value);
        return Promise.resolve();
      },
      delete: (key) => {
        store.delete(key);
        return Promise.resolve();
      },
    },
  };
}

function activateWithFakes(): {
  secrets: ReturnType<typeof secretsFake>;
  subscriptions: unknown[];
} {
  const secrets = secretsFake();
  const subscriptions: unknown[] = [];
  activate({ secrets: secrets.api, subscriptions } as never);
  return { secrets, subscriptions };
}

beforeEach(() => {
  fake.reset();
  fake.config.set('serverUrl', 'http://127.0.0.1:3000');
  fake.config.set('workspace', 'default');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loopback server url', () => {
  it('accepts IPv4 and IPv6 loopback origins with a port', () => {
    expect(parseLoopbackServerUrl('http://127.0.0.1:4100').ok).toBe(true);
    expect(parseLoopbackServerUrl('http://[::1]:4100').ok).toBe(true);
  });

  it.each([
    'http://localhost:4100',
    'http://10.0.0.2:4100',
    'https://127.0.0.1:4100',
    'http://127.0.0.1',
    'http://user:pw@127.0.0.1:4100',
    'http://127.0.0.1:4100/api',
    'not a url',
  ])('refuses %s', (url) => {
    const parsed = parseLoopbackServerUrl(url);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('forbidden');
    }
  });
});

describe('connect command', () => {
  it('stores the token only in secret storage', async () => {
    const { secrets } = activateWithFakes();
    fake.inputs.push('http://127.0.0.1:4100', 'team-a', '  secret-token  ');
    await fake.commands.get('ambrosio.connect')?.();
    expect(secrets.store.get('ambrosio.sessionToken.team-a')).toBe('secret-token');
    expect(fake.config.get('workspace')).toBe('team-a');
    expect(fake.config.get('serverUrl')).toBe('http://127.0.0.1:4100');
    expect(JSON.stringify([...fake.config.entries()])).not.toContain('secret-token');
    expect(JSON.stringify(fake.messages)).not.toContain('secret-token');
  });

  it('refuses a non-loopback url and stores nothing', async () => {
    const { secrets } = activateWithFakes();
    fake.inputs.push('http://localhost:4100', 'default', 'secret-token');
    await fake.commands.get('ambrosio.connect')?.();
    expect(secrets.store.size).toBe(0);
    expect(fake.messages.error.length).toBe(1);
  });

  it('removes the token on disconnect', async () => {
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    await fake.commands.get('ambrosio.disconnect')?.();
    expect(secrets.store.size).toBe(0);
  });
});

describe('workspace selection', () => {
  const workspaces = {
    items: [
      { slug: 'other', displayName: 'Other', isDefault: false, state: 'active', repoCount: 0 },
    ],
  };

  it('switches to a workspace that already has a stored token', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(jsonResponse(workspaces)));
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'default-token');
    secrets.store.set(tokenSecretKey('other'), 'other-token');
    await fake.commands.get('ambrosio.selectWorkspace')?.();
    expect(fake.config.get('workspace')).toBe('other');
  });

  it('asks to connect when the chosen workspace has no stored token', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(jsonResponse(workspaces)));
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'default-token');
    fake.inputs.push('http://127.0.0.1:3000', 'other', 'other-token');
    await fake.commands.get('ambrosio.selectWorkspace')?.();
    expect(secrets.store.get(tokenSecretKey('other'))).toBe('other-token');
    expect(fake.config.get('workspace')).toBe('other');
  });
});

describe('follow-up and lock commands', () => {
  const cardId = 'repo:src/greet.ts@blob-1:16-21';

  it('posts the follow-up with the bearer token and a byte-range card id', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return Promise.resolve(jsonResponse({ answer: 'It greets.' }));
    });
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    fake.inputs.push('  What does it do?  ');
    await fake.commands.get('ambrosio.askFollowUp')?.({ cardId });
    expect(requests.length).toBe(1);
    expect(requests[0]?.url).toBe(
      'http://127.0.0.1:3000/api/v2/ws/default/code/hover-explain/follow-up',
    );
    expect(requests[0]?.init.headers).toMatchObject({ Authorization: 'Bearer secret-token' });
    expect(JSON.parse(requests[0]?.init.body as string)).toEqual({
      cardId,
      question: 'What does it do?',
    });
  });

  it('posts the preference lock with the card id and payload hash', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return Promise.resolve(jsonResponse({ proposalId: 'p-1' }));
    });
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    await fake.commands.get('ambrosio.lockPreference')?.({ cardId, payloadHash: 'hash-1' });
    expect(requests.length).toBe(1);
    expect(requests[0]?.url).toBe(
      'http://127.0.0.1:3000/api/v2/ws/default/code/hover-explain/lock-preference',
    );
    expect(requests[0]?.init.headers).toMatchObject({ Authorization: 'Bearer secret-token' });
    expect(JSON.parse(requests[0]?.init.body as string)).toMatchObject({
      cardId,
      payloadHash: 'hash-1',
    });
  });

  it('sends no request when invoked without arguments', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(jsonResponse({})));
    vi.stubGlobal('fetch', fetchSpy);
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    await fake.commands.get('ambrosio.askFollowUp')?.();
    await fake.commands.get('ambrosio.lockPreference')?.();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('builds the card id from the hovered byte range, not from lines', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(jsonResponse(PAYLOAD)));
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    const document = createFakeDocument(FILE, SOURCE);
    fake.textDocuments.push(document);
    fake.repositories.push({
      rootUri: Uri.file('/work/repo'),
      hashObject: () => Promise.resolve('blob-1'),
      diffWithHEAD: () => Promise.resolve(''),
    });
    const hover = await fake.hoverProviders[0]?.provideHover(document, new Position(0, 18));
    expect(decodeURIComponent(hover?.contents.value ?? '')).toContain(`"cardId":"${cardId}"`);
  });
});

describe('hover cache', () => {
  it('remembers a not-found answer per revision and range', async () => {
    const hoverExplain = vi.fn(() =>
      Promise.resolve({ ok: false as const, error: appError('not_found', 'none') }),
    );
    const cache = new HoverCache({ hoverExplain });
    await cache.explain(target());
    await cache.explain(target());
    expect(hoverExplain).toHaveBeenCalledTimes(1);
    await cache.explain(target({ startByte: 30, endByte: 35, character: 3 }));
    expect(hoverExplain).toHaveBeenCalledTimes(2);
    await cache.explain(target({ startByte: 30, endByte: 35, character: 3 }));
    expect(hoverExplain).toHaveBeenCalledTimes(2);
    cache.forgetFile('repo', 'src/greet.ts');
    await cache.explain(target());
    expect(hoverExplain).toHaveBeenCalledTimes(3);
  });

  it('asks again after a transient failure', async () => {
    const hoverExplain = vi.fn(() =>
      Promise.resolve({ ok: false as const, error: appError('unavailable', 'down') }),
    );
    const cache = new HoverCache({ hoverExplain });
    await cache.explain(target());
    await cache.explain(target());
    expect(hoverExplain).toHaveBeenCalledTimes(2);
  });

  it('reads the explain route once per file revision', async () => {
    const hoverExplain = vi.fn(() => Promise.resolve({ ok: true as const, value: PAYLOAD }));
    const cache = new HoverCache({ hoverExplain });
    await cache.explain(target());
    await cache.explain(target({ character: 19 }));
    expect(hoverExplain).toHaveBeenCalledTimes(1);
    await cache.explain(target({ blobSha: 'blob-2' }));
    expect(hoverExplain).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight request between concurrent hovers', async () => {
    const hoverExplain = vi.fn(() => Promise.resolve({ ok: true as const, value: PAYLOAD }));
    const cache = new HoverCache({ hoverExplain });
    await Promise.all([cache.explain(target()), cache.explain(target())]);
    expect(hoverExplain).toHaveBeenCalledTimes(1);
  });
});

describe('hover provider', () => {
  it('serves the cached payload and never calls follow-up or lock routes', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
      calls.push(input);
      return Promise.resolve(jsonResponse(PAYLOAD));
    });
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    const document = createFakeDocument(FILE, SOURCE);
    fake.textDocuments.push(document);
    fake.repositories.push({
      rootUri: Uri.file('/work/repo'),
      hashObject: () => Promise.resolve('blob-1'),
      diffWithHEAD: () => Promise.resolve(''),
    });
    const provider = fake.hoverProviders[0];
    const first = await provider?.provideHover(document, new Position(0, 18));
    const second = await provider?.provideHover(document, new Position(0, 19));
    expect(first?.contents).toBeInstanceOf(MarkdownString);
    expect(second?.contents.value).toContain('greet');
    expect(calls).toEqual(['http://127.0.0.1:3000/api/v2/ws/default/code/hover-explain']);
  });

  it('limits trusted command links to the three hover commands', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(jsonResponse(PAYLOAD)));
    const { secrets } = activateWithFakes();
    secrets.store.set(tokenSecretKey('default'), 'secret-token');
    const document = createFakeDocument(FILE, SOURCE);
    fake.textDocuments.push(document);
    fake.repositories.push({
      rootUri: Uri.file('/work/repo'),
      hashObject: () => Promise.resolve('blob-1'),
      diffWithHEAD: () => Promise.resolve(''),
    });
    const hover = await fake.hoverProviders[0]?.provideHover(document, new Position(0, 18));
    expect(hover?.contents.isTrusted).toEqual({
      enabledCommands: [
        'ambrosio.toggleHoverTab',
        'ambrosio.askFollowUp',
        'ambrosio.lockPreference',
      ],
    });
  });
});

describe('hover markdown', () => {
  it('links only to the three hover commands', () => {
    for (const tab of ['what', 'why'] as const) {
      const markdown = renderHoverMarkdown(PAYLOAD, tab, target());
      const commands = [...markdown.matchAll(/\(command:([A-Za-z.]+)\?/g)].map((match) => match[1]);
      expect(commands.length).toBe(3);
      for (const command of commands) {
        expect([
          'ambrosio.toggleHoverTab',
          'ambrosio.askFollowUp',
          'ambrosio.lockPreference',
        ]).toContain(command);
      }
      expect(markdown).not.toMatch(/\]\((?!command:)/);
    }
  });

  it('shows the active tab body and hides the lock link when locking is unavailable', () => {
    const why = renderHoverMarkdown(PAYLOAD, 'why', target());
    expect(why).toContain('Used by one caller');
    expect(why).not.toContain('Returns the name');
    const noLock = renderHoverMarkdown(
      { ...PAYLOAD, actions: { canSteerPatch: false, canLockAsPreference: false } },
      'what',
      target(),
    );
    expect(noLock).not.toContain('ambrosio.lockPreference');
  });

  it('neutralises markdown in payload text', () => {
    const markdown = renderHoverMarkdown(
      { ...PAYLOAD, what: { ...PAYLOAD.what, summarySte100: '[click](command:evil)' } },
      'what',
      target(),
    );
    expect(markdown).not.toContain('[click](command:evil)');
  });
});

describe('gutter pills', () => {
  it('creates one labelled pill per changed hunk', () => {
    const pills = computeGutterPills([
      { startLine: 2, endLine: 4 },
      { startLine: 9, endLine: 9 },
    ]);
    expect(pills).toEqual([
      { startLine: 2, endLine: 4, label: '3 lines changed' },
      { startLine: 9, endLine: 9, label: '1 line changed' },
    ]);
  });

  it('reads new-file ranges from a unified diff and skips pure deletions', () => {
    const diff = ['@@ -1,2 +1,3 @@', '+x', '@@ -10,2 +11,0 @@', '@@ -20 +30 @@'].join('\n');
    expect(parseUnifiedDiffHunks(diff)).toEqual([
      { startLine: 0, endLine: 2 },
      { startLine: 29, endLine: 29 },
    ]);
  });
});

describe('ambrosio client', () => {
  it('sends the bearer token to the workspace route and validates the response', async () => {
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(PAYLOAD));
    const client = createAmbrosioClient({
      baseUrl: new URL('http://127.0.0.1:3000'),
      workspace: 'default',
      getToken: () => Promise.resolve('secret-token'),
      fetchImpl,
    });
    const result = await client.hoverExplain({
      repoSlug: 'repo',
      filePath: 'src/greet.ts',
      blobSha: 'blob-1',
      astNodeRange: { startByte: 0, endByte: 1 },
    });
    expect(result.ok).toBe(true);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-token' });
  });

  it('fails closed without a token and rejects malformed responses', async () => {
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse({ nope: true }));
    const noToken = createAmbrosioClient({
      baseUrl: new URL('http://127.0.0.1:3000'),
      workspace: 'default',
      getToken: () => Promise.resolve(undefined),
      fetchImpl,
    });
    const request = {
      repoSlug: 'repo',
      filePath: 'src/greet.ts',
      blobSha: 'blob-1',
      astNodeRange: { startByte: 0, endByte: 1 },
    };
    expect((await noToken.hoverExplain(request)).ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    const withToken = createAmbrosioClient({
      baseUrl: new URL('http://127.0.0.1:3000'),
      workspace: 'default',
      getToken: () => Promise.resolve('secret-token'),
      fetchImpl,
    });
    expect((await withToken.hoverExplain(request)).ok).toBe(false);
  });
});

describe('package size', () => {
  it('keeps the extension source under 2500 lines', () => {
    const srcDir = fileURLToPath(new URL('.', import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    const lines = walk(srcDir)
      .filter((path) => path.endsWith('.ts'))
      .reduce((total, path) => total + readFileSync(path, 'utf8').split('\n').length, 0);
    expect(lines).toBeLessThan(2500);
  });
});
