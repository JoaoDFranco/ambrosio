// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from 'node:events';

import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import type { LocalGenerateRequest, LocalModelProviderPort } from '@ambrosio/app-platform';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { LocalModelProfile } from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createLocalRuntimeAdapter,
  createVllmBatchAdapter,
  type FileDigest,
  type LocalRuntimeAdapterDeps,
} from '../local-models/runtime-adapters.js';
import {
  createLocalRuntimeMonitor,
  createLoopbackGuard,
  createSystemRuntimeProbes,
  LOCAL_MODEL_ADMISSION_WAIT_MS,
  loopbackRequest,
  parseLoopbackLocator,
  parseMacThermal,
  type AdmissionJob,
  type FsProbe,
  type FsStat,
  type LocalRuntimeMonitor,
  type LoopbackEndpoint,
  type LoopbackRequest,
  type LoopbackResponse,
  type RuntimeProbe,
} from '../local-models/loopback-and-runtime-monitor.js';
import type { SecretValue } from '../secrets/keychain.js';

import { isLoopbackBaseUrl, OpenAiCompatibleProvider } from './openai-compatible.js';

const requestMock = vi.hoisted(() => vi.fn());
vi.mock('node:http', () => ({ request: requestMock }));

class TestClock implements Clock {
  #ms = Date.parse('2026-01-15T12:00:00.000Z');
  now(): Date {
    return new Date(this.#ms);
  }
  advanceMs(ms: number): void {
    this.#ms += ms;
  }
}

const GIB = 1_073_741_824;

type Sent = { endpoint: LoopbackEndpoint; req: LoopbackRequest };

function fakeTransport(
  respond: (sent: Sent) => Result<LoopbackResponse> | Promise<Result<LoopbackResponse>>,
): {
  calls: Sent[];
  transport: (e: LoopbackEndpoint, r: LoopbackRequest) => Promise<Result<LoopbackResponse>>;
} {
  const calls: Sent[] = [];
  return {
    calls,
    transport: async (endpoint, req) => {
      const sent = { endpoint, req };
      calls.push(sent);
      return respond(sent);
    },
  };
}

function json(body: unknown): Result<LoopbackResponse> {
  return ok({ status: 200, body: JSON.stringify(body), headers: {} });
}

function fsProbeOf(entries: Record<string, Partial<FsStat>>, uid = 1000): FsProbe {
  return {
    currentUid: () => uid,
    lstat: (target) => {
      const entry = entries[target];
      if (entry === undefined) {
        return Promise.resolve(err(appError('unavailable', 'missing')));
      }
      return Promise.resolve(
        ok({
          isSocket: false,
          isSymbolicLink: false,
          isDirectory: false,
          mode: 0,
          uid,
          ...entry,
        }),
      );
    },
  };
}

const SOCKET_OK = {
  '/run/ambrosio/ollama.sock': { isSocket: true, mode: 0o140700 },
  '/run/ambrosio': { isDirectory: true, mode: 0o40700 },
};

function probeOf(overrides: Partial<RuntimeProbe> = {}): RuntimeProbe {
  return {
    totalMemoryBytes: 32 * GIB,
    freeMemoryBytes: 24 * GIB,
    gpuMemoryBytes: null,
    thermal: 'nominal',
    power: 'ac',
    ...overrides,
  };
}

function monitorOf(
  state: { probe: RuntimeProbe },
  clock: Clock = new TestClock(),
  minimumGb = 8,
): LocalRuntimeMonitor {
  return createLocalRuntimeMonitor({
    clock,
    probes: { probe: () => Promise.resolve(state.probe) },
    logger: newRecordingLogger(),
    minimumMemoryGbFor: () => minimumGb,
  });
}

function job(overrides: Partial<AdmissionJob> = {}): AdmissionJob {
  return {
    tier: 'L2',
    lane: 'background',
    hardwareTier: 'gb_16_32',
    signal: new AbortController().signal,
    ...overrides,
  };
}

const PROFILE: LocalModelProfile = {
  id: 'p1',
  modelId: 'open-x:8b',
  family: { familyId: 'open-x', kind: 'open_weight', parameterBillions: 8 },
  runtime: 'ollama',
  locator: 'models/open-x-8b.gguf',
  weightsSha256: `sha256:${'a'.repeat(64)}`,
  license: 'apache-2.0',
  licenseApproved: true,
  parameterBillions: 8,
  contextTokens: 8192,
  quantization: 'q4',
  hardwareTier: 'gb_16_32',
  assignedTier: 'L2',
  jobs: ['summary'],
  eligibleToClose: false,
};

const REQUEST: LocalGenerateRequest = {
  profileId: 'p1',
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 64,
  temperature: 0,
  storageScope: 'brain',
  classification: 'internal',
};

const SCHEMA = {
  type: 'object',
  required: ['answer'],
  properties: { answer: { type: 'string' } },
  additionalProperties: false,
};

function adapterDeps(
  transport: LocalRuntimeAdapterDeps['transport'],
  overrides: Partial<LocalRuntimeAdapterDeps> = {},
  env: Record<string, string> = {},
  monitor: LocalRuntimeMonitor = monitorOf({ probe: probeOf() }),
): LocalRuntimeAdapterDeps {
  return {
    runtimeLocator: 'http://127.0.0.1:11434',
    guard: createLoopbackGuard({ env, fsProbe: fsProbeOf(SOCKET_OK) }),
    monitor,
    transport,
    clock: new TestClock(),
    checkLicense: () => ok(undefined),
    ...overrides,
  };
}

function adapterFor(
  kind: Parameters<typeof createLocalRuntimeAdapter>[0],
  deps: LocalRuntimeAdapterDeps,
): LocalModelProviderPort {
  return unwrap(createLocalRuntimeAdapter(kind, deps));
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error('expected an ok result');
  }
  return result.value;
}

describe('loopback locator parsing', () => {
  it.each([
    'http://192.168.1.50:11434',
    'http://localhost:11434',
    'http://0.0.0.0:8080',
    'https://api.example.com',
    'https://127.0.0.1:11434',
    'http://user:pw@127.0.0.1:11434',
    'http://127.0.0.1:11434?x=1',
    'http://127.0.0.1:11434#frag',
    'http://127.0.0.1:99999',
    'unix://relative/path.sock',
  ])('rejects %s as a non-loopback endpoint', (locator) => {
    const parsed = parseLoopbackLocator(locator);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('forbidden');
      expect(parsed.error.details?.['reason']).toBe('non_loopback_endpoint');
    }
  });

  it('accepts literal loopback addresses and absolute unix sockets', () => {
    expect(parseLoopbackLocator('http://127.0.0.1:11434')).toEqual(
      ok({ kind: 'tcp', host: '127.0.0.1', port: 11434 }),
    );
    expect(parseLoopbackLocator('http://[::1]:8080')).toEqual(
      ok({ kind: 'tcp', host: '::1', port: 8080 }),
    );
    expect(parseLoopbackLocator('unix:///run/ambrosio/ollama.sock')).toEqual(
      ok({ kind: 'unix', socketPath: '/run/ambrosio/ollama.sock' }),
    );
    expect(isLoopbackBaseUrl('http://127.0.0.1:1234/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://localhost:1234/v1')).toBe(false);
  });

  it('writes zero bytes to the transport when the locator is not loopback', async () => {
    for (const locator of [
      'http://192.168.1.50:11434',
      'http://localhost:11434',
      'http://0.0.0.0:8080',
      'https://api.example.com',
    ]) {
      const { calls, transport } = fakeTransport(() => json({}));
      const adapter = adapterFor('ollama', adapterDeps(transport, { runtimeLocator: locator }));
      const result = await adapter.generate(PROFILE, REQUEST);
      expect(result.ok).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });
});

describe('loopback guard', () => {
  it('rejects a unix socket whose parent directory is 0755', async () => {
    const guard = createLoopbackGuard({
      env: {},
      fsProbe: fsProbeOf({
        '/run/ambrosio/ollama.sock': { isSocket: true },
        '/run/ambrosio': { isDirectory: true, mode: 0o40755 },
      }),
    });
    const result = await guard.check('unix:///run/ambrosio/ollama.sock', {
      classification: 'internal',
      storageScope: 'brain',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects a unix socket path that is a symlink', async () => {
    const guard = createLoopbackGuard({
      env: {},
      fsProbe: fsProbeOf({
        '/run/ambrosio/ollama.sock': { isSymbolicLink: true },
        '/run/ambrosio': { isDirectory: true, mode: 0o40700 },
      }),
    });
    const result = await guard.check('unix:///run/ambrosio/ollama.sock', {
      classification: 'internal',
      storageScope: 'brain',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects a socket directory owned by another user', async () => {
    const guard = createLoopbackGuard({
      env: {},
      fsProbe: fsProbeOf({
        '/run/ambrosio/ollama.sock': { isSocket: true },
        '/run/ambrosio': { isDirectory: true, mode: 0o40700, uid: 0 },
      }),
    });
    const result = await guard.check('unix:///run/ambrosio/ollama.sock', {
      classification: 'internal',
      storageScope: 'brain',
    });
    expect(result.ok).toBe(false);
  });

  it('accepts a real socket inside a 0700 directory owned by the current user', async () => {
    const guard = createLoopbackGuard({ env: {}, fsProbe: fsProbeOf(SOCKET_OK) });
    const result = await guard.check('unix:///run/ambrosio/ollama.sock', {
      classification: 'internal',
      storageScope: 'brain',
    });
    expect(result.ok).toBe(true);
  });

  it('refuses a confidential payload when HTTPS_PROXY is set and sends nothing', async () => {
    const { calls, transport } = fakeTransport(() => json({}));
    const adapter = adapterFor(
      'ollama',
      adapterDeps(transport, {}, { https_proxy: 'http://proxy.example:3128' }),
    );
    const result = await adapter.generate(PROFILE, { ...REQUEST, classification: 'confidential' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('proxy_env_present');
    }
    expect(calls).toHaveLength(0);
  });

  it('checks the environment again on every request', async () => {
    const env: Record<string, string> = {};
    const guard = createLoopbackGuard({ env, fsProbe: fsProbeOf(SOCKET_OK) });
    const payload = { classification: 'restricted', storageScope: 'brain' } as const;
    expect((await guard.check('http://127.0.0.1:1', payload)).ok).toBe(true);
    env['ALL_PROXY'] = 'socks5://127.0.0.1:9';
    expect((await guard.check('http://127.0.0.1:1', payload)).ok).toBe(false);
  });

  it('lets an internal payload through when a proxy variable is set', async () => {
    const guard = createLoopbackGuard({
      env: { HTTP_PROXY: 'http://p:1' },
      fsProbe: fsProbeOf({}),
    });
    const result = await guard.check('http://127.0.0.1:1', {
      classification: 'internal',
      storageScope: 'brain',
    });
    expect(result.ok).toBe(true);
  });
});

describe('loopback request', () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  function respondWith(status: number, headers: Record<string, string>, body = ''): void {
    requestMock.mockImplementation(
      (_options: unknown, callback: (response: EventEmitter) => void) => {
        const outgoing = Object.assign(new EventEmitter(), {
          write: vi.fn(),
          setTimeout: vi.fn(),
          destroy: vi.fn(),
          end: () => {
            const response = Object.assign(new EventEmitter(), {
              statusCode: status,
              headers,
              resume: vi.fn(),
            });
            callback(response);
            if (body !== '') {
              response.emit('data', Buffer.from(body));
            }
            response.emit('end');
          },
        });
        return outgoing;
      },
    );
  }

  it('refuses a 302 redirect from a loopback runtime', async () => {
    respondWith(302, { location: 'http://203.0.113.9/' });
    const result = await loopbackRequest(
      { kind: 'tcp', host: '127.0.0.1', port: 1 },
      { method: 'GET', path: '/' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
      expect(result.error.details?.['reason']).toBe('redirect_refused');
    }
  });

  it('connects to the literal IP without an agent and maps non-2xx to external_failed', async () => {
    respondWith(500, {}, 'boom');
    const result = await loopbackRequest(
      { kind: 'tcp', host: '127.0.0.1', port: 7 },
      { method: 'POST', path: '/x', body: '{}' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
    }
    const options = requestMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options['host']).toBe('127.0.0.1');
    expect(options['agent']).toBe(false);
    expect(options['lookup']).toBeUndefined();
  });

  it('returns the body of a 2xx response', async () => {
    respondWith(200, { 'content-type': 'application/json' }, '{"a":1}');
    const result = await loopbackRequest(
      { kind: 'unix', socketPath: '/run/x.sock' },
      { method: 'GET', path: '/' },
    );
    expect(result).toEqual(
      ok({ status: 200, body: '{"a":1}', headers: { 'content-type': 'application/json' } }),
    );
    expect((requestMock.mock.calls[0]?.[0] as Record<string, unknown>)['socketPath']).toBe(
      '/run/x.sock',
    );
  });
});

describe('runtime request bodies and structured output', () => {
  it('ollama sends the chat body with format and unloads with keep_alive 0', async () => {
    const { calls, transport } = fakeTransport(() =>
      json({ message: { content: '{"answer":"yes"}' } }),
    );
    const adapter = adapterFor('ollama', adapterDeps(transport, { keepAlive: '5m' }));
    const result = await adapter.generate(PROFILE, { ...REQUEST, jsonSchema: SCHEMA });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.parsed).toEqual({ answer: 'yes' });
    }
    expect(calls[0]?.req.path).toBe('/api/chat');
    expect(JSON.parse(calls[0]?.req.body ?? '')).toEqual({
      model: 'open-x:8b',
      messages: REQUEST.messages,
      stream: false,
      format: SCHEMA,
      keep_alive: '5m',
      options: { temperature: 0, num_predict: 64 },
    });
    const unloaded = await adapter.unload(PROFILE);
    expect(unloaded.ok).toBe(true);
    expect(calls[1]?.req.path).toBe('/api/generate');
    expect(JSON.parse(calls[1]?.req.body ?? '')).toEqual({ model: 'open-x:8b', keep_alive: 0 });
  });

  it('mlx-lm sends a chat completions body and reports unload as unsupported', async () => {
    const { calls, transport } = fakeTransport(() =>
      json({ choices: [{ message: { content: '{"answer":"ok"}' } }] }),
    );
    const adapter = adapterFor('mlx-lm', adapterDeps(transport));
    const result = await adapter.generate(PROFILE, { ...REQUEST, jsonSchema: SCHEMA });
    expect(result.ok).toBe(true);
    expect(calls[0]?.req.path).toBe('/v1/chat/completions');
    expect(JSON.parse(calls[0]?.req.body ?? '')).toEqual({
      model: 'open-x:8b',
      messages: REQUEST.messages,
      temperature: 0,
      max_tokens: 64,
    });
    const unloaded = await adapter.unload(PROFILE);
    expect(!unloaded.ok && unloaded.error.code).toBe('unsupported');
  });

  it('mlx-lm refuses a LoRA adapter outside the workspace root', async () => {
    const { calls, transport } = fakeTransport(() => json({}));
    const adapter = adapterFor(
      'mlx-lm',
      adapterDeps(transport, { workspaceRoot: '/work/ws', loraAdapterPath: '/etc/lora' }),
    );
    const result = await adapter.generate(PROFILE, REQUEST);
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(calls).toHaveLength(0);
  });

  it('mlx-lm accepts a LoRA adapter inside the workspace root', async () => {
    const { calls, transport } = fakeTransport(() =>
      json({ choices: [{ message: { content: 'x' } }] }),
    );
    const adapter = adapterFor(
      'mlx-lm',
      adapterDeps(transport, { workspaceRoot: '/work/ws', loraAdapterPath: '/work/ws/lora' }),
    );
    expect((await adapter.generate(PROFILE, REQUEST)).ok).toBe(true);
    expect((JSON.parse(calls[0]?.req.body ?? '') as Record<string, unknown>)['adapters']).toBe(
      '/work/ws/lora',
    );
  });

  it('llama-cpp sends the completion body with the grammar and reports unload as unsupported', async () => {
    const digest: FileDigest = {
      mtimeMs: () => Promise.resolve(ok(1)),
      sha256Hex: () => Promise.resolve(ok('a'.repeat(64))),
    };
    const { calls, transport } = fakeTransport(() => json({ content: '{"answer":"g"}' }));
    const adapter = adapterFor(
      'llama-cpp',
      adapterDeps(transport, { modelsRoot: process.cwd(), fileDigest: digest }),
    );
    const grammar = 'root ::= "{}"';
    const result = await adapter.generate(PROFILE, { ...REQUEST, grammar, jsonSchema: SCHEMA });
    expect(result.ok).toBe(true);
    expect(calls[0]?.req.path).toBe('/completion');
    const body = JSON.parse(calls[0]?.req.body ?? '') as Record<string, unknown>;
    expect(body['grammar']).toBe(grammar);
    expect(body['n_predict']).toBe(64);
    expect(body['temperature']).toBe(0);
    expect(typeof body['prompt']).toBe('string');
    expect((await adapter.unload(PROFILE)).ok).toBe(false);
  });

  it('vllm sends a strict json_schema response format and batches sequentially', async () => {
    const { calls, transport } = fakeTransport(() =>
      json({ choices: [{ message: { content: '{"answer":"v"}' } }] }),
    );
    const adapter = createVllmBatchAdapter(adapterDeps(transport));
    const batch = await adapter.generateBatch([
      { profile: PROFILE, request: { ...REQUEST, jsonSchema: SCHEMA } },
      { profile: PROFILE, request: { ...REQUEST, jsonSchema: SCHEMA } },
    ]);
    expect(batch.ok && batch.value).toHaveLength(2);
    const body = JSON.parse(calls[0]?.req.body ?? '') as Record<string, unknown>;
    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: { name: 'local_model_output', schema: SCHEMA, strict: true },
    });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['ollama', { message: { content: 'not json' } }],
    ['mlx-lm', { choices: [{ message: { content: 'not json' } }] }],
    ['vllm', { choices: [{ message: { content: 'not json' } }] }],
  ] as const)('%s returns schema_mismatch for malformed structured output', async (kind, reply) => {
    const { transport } = fakeTransport(() => json(reply));
    const adapter = adapterFor(kind, adapterDeps(transport));
    const result = await adapter.generate(PROFILE, { ...REQUEST, jsonSchema: SCHEMA });
    expect(!result.ok && result.error.code).toBe('schema_mismatch');
  });

  it('returns schema_mismatch when valid JSON breaks the requested schema', async () => {
    const { transport } = fakeTransport(() => json({ message: { content: '{"other":1}' } }));
    const adapter = adapterFor('ollama', adapterDeps(transport));
    const result = await adapter.generate(PROFILE, { ...REQUEST, jsonSchema: SCHEMA });
    expect(!result.ok && result.error.code).toBe('schema_mismatch');
  });

  it('llama-cpp returns schema_mismatch for malformed structured output', async () => {
    const digest: FileDigest = {
      mtimeMs: () => Promise.resolve(ok(1)),
      sha256Hex: () => Promise.resolve(ok('a'.repeat(64))),
    };
    const { transport } = fakeTransport(() => json({ content: 'nope' }));
    const adapter = adapterFor(
      'llama-cpp',
      adapterDeps(transport, { modelsRoot: process.cwd(), fileDigest: digest }),
    );
    const result = await adapter.generate(PROFILE, { ...REQUEST, jsonSchema: SCHEMA });
    expect(!result.ok && result.error.code).toBe('schema_mismatch');
  });

  it('llama-cpp refuses a GGUF whose SHA-256 differs from the pinned hash', async () => {
    const digest: FileDigest = {
      mtimeMs: () => Promise.resolve(ok(1)),
      sha256Hex: () => Promise.resolve(ok('b'.repeat(64))),
    };
    const { calls, transport } = fakeTransport(() => json({ content: 'x' }));
    const adapter = adapterFor(
      'llama-cpp',
      adapterDeps(transport, { modelsRoot: process.cwd(), fileDigest: digest }),
    );
    const result = await adapter.generate(PROFILE, REQUEST);
    expect(!result.ok && result.error.details?.['reason']).toBe('weights_hash_mismatch');
    expect(calls).toHaveLength(0);
  });

  it('llama-cpp hashes the weights once while the file is unchanged', async () => {
    const sha256Hex = vi.fn(() => Promise.resolve(ok('a'.repeat(64))));
    const digest: FileDigest = { mtimeMs: () => Promise.resolve(ok(7)), sha256Hex };
    const { transport } = fakeTransport(() => json({ content: 'x' }));
    const adapter = adapterFor(
      'llama-cpp',
      adapterDeps(transport, { modelsRoot: process.cwd(), fileDigest: digest }),
    );
    await adapter.generate(PROFILE, REQUEST);
    await adapter.generate(PROFILE, REQUEST);
    expect(sha256Hex).toHaveBeenCalledTimes(1);
  });

  it('refuses the onnx-jev runtime because another adapter serves it', () => {
    const { transport } = fakeTransport(() => json({}));
    const result = createLocalRuntimeAdapter('onnx-jev', adapterDeps(transport));
    expect(result.ok).toBe(false);
  });
});

describe('licence and memory admission', () => {
  it('returns licence_not_allowed with zero bytes sent', async () => {
    const { calls, transport } = fakeTransport(() => json({}));
    const adapter = adapterFor(
      'ollama',
      adapterDeps(transport, {
        checkLicense: () => err(appError('forbidden', 'licence refused')),
      }),
    );
    const result = await adapter.generate(PROFILE, REQUEST);
    expect(!result.ok && result.error.details?.['reason']).toBe('licence_not_allowed');
    expect(calls).toHaveLength(0);
  });

  it('returns insufficient_memory when free memory is at or below the tier minimum', async () => {
    const state = { probe: probeOf({ freeMemoryBytes: 8 * GIB }) };
    const monitor = monitorOf(state, new TestClock(), 8);
    const { calls, transport } = fakeTransport(() => json({}));
    const adapter = adapterFor('ollama', adapterDeps(transport, {}, {}, monitor));
    const result = await adapter.generate(PROFILE, REQUEST);
    expect(!result.ok && result.error.details?.['reason']).toBe('insufficient_memory');
    expect(calls).toHaveLength(0);
    state.probe = probeOf({ freeMemoryBytes: 8 * GIB + 1 });
    const retried = await monitor.admit(job());
    expect(retried.ok).toBe(true);
  });

  it('shares two slots between adapters built for two workspaces over one monitor', async () => {
    const monitor = monitorOf({ probe: probeOf() });
    const gate: { release: () => void } = { release: () => undefined };
    const blocked = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const first = fakeTransport(async () => {
      await blocked;
      return json({ message: { content: 'a' } });
    });
    const second = fakeTransport(() => json({ message: { content: 'b' } }));
    const a = adapterFor('ollama', adapterDeps(first.transport, {}, {}, monitor));
    const b = adapterFor('ollama', adapterDeps(second.transport, {}, {}, monitor));
    const running = a.generate(PROFILE, REQUEST);
    await vi.waitFor(() => {
      expect(first.calls).toHaveLength(1);
    });
    const interactiveProfile = { ...PROFILE, assignedTier: 'L1' as const };
    const other = await b.generate(interactiveProfile, REQUEST);
    expect(other.ok).toBe(true);
    const held = await monitor.admit(job({ lane: 'interactive', tier: 'L1' }));
    expect(held.ok).toBe(true);
    const third = monitor.admit(job({ lane: 'gate' }));
    let settled = false;
    void third.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.release();
    await running;
    const lease = await third;
    expect(lease.ok).toBe(true);
    if (held.ok) held.value.release();
    if (lease.ok) lease.value.release();
  });
});

describe('local runtime monitor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('caps concurrency at one under serious thermal state', async () => {
    vi.useFakeTimers();
    const monitor = monitorOf({ probe: probeOf({ thermal: 'serious' }) });
    const first = await monitor.admit(job({ tier: 'L1', lane: 'interactive' }));
    expect(first.ok).toBe(true);
    const second = monitor.admit(job({ tier: 'L1', lane: 'interactive' }));
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    if (first.ok) first.value.release();
    expect((await second).ok).toBe(true);
  });

  it('pauses background L2 under critical thermal state', async () => {
    const monitor = monitorOf({ probe: probeOf({ thermal: 'critical' }) });
    const result = await monitor.admit(job({ lane: 'background' }));
    expect(!result.ok && result.error.details?.['reason']).toBe('thermal_critical');
  });

  it('pauses background and gate L2 on battery but admits an interactive L1', async () => {
    const monitor = monitorOf({ probe: probeOf({ power: 'battery' }) });
    const background = await monitor.admit(job({ lane: 'background' }));
    const gate = await monitor.admit(job({ lane: 'gate', tier: 'L2' }));
    const interactive = await monitor.admit(job({ lane: 'interactive', tier: 'L1' }));
    expect(!background.ok && background.error.details?.['reason']).toBe(
      'on_battery_background_paused',
    );
    expect(!gate.ok && gate.error.details?.['reason']).toBe('on_battery_background_paused');
    expect(interactive.ok).toBe(true);
  });

  it('lets an interactive request take the reserved slot while the shared slot is held', async () => {
    const monitor = monitorOf({ probe: probeOf() });
    const shared = await monitor.admit(job({ lane: 'background' }));
    expect(shared.ok).toBe(true);
    const interactive = await monitor.admit(job({ lane: 'interactive', tier: 'L1' }));
    expect(interactive.ok).toBe(true);
  });

  it('admits a waiting gate request before an earlier background request', async () => {
    vi.useFakeTimers();
    const monitor = monitorOf({ probe: probeOf() });
    const shared = await monitor.admit(job({ lane: 'background' }));
    const order: string[] = [];
    const background = monitor.admit(job({ lane: 'background' })).then((r) => {
      order.push('background');
      return r;
    });
    const gate = monitor.admit(job({ lane: 'gate' })).then((r) => {
      order.push('gate');
      return r;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual([]);
    if (shared.ok) shared.value.release();
    const gateLease = await gate;
    expect(order).toEqual(['gate']);
    if (gateLease.ok) gateLease.value.release();
    await background;
    expect(order).toEqual(['gate', 'background']);
  });

  it('returns slots_full after the admission wait elapses', async () => {
    vi.useFakeTimers();
    const monitor = monitorOf({ probe: probeOf() });
    const shared = await monitor.admit(job({ lane: 'background' }));
    expect(shared.ok).toBe(true);
    const waiting = monitor.admit(job({ lane: 'background' }));
    await vi.advanceTimersByTimeAsync(LOCAL_MODEL_ADMISSION_WAIT_MS);
    const result = await waiting;
    expect(!result.ok && result.error.details?.['reason']).toBe('slots_full');
  });

  it('returns cancelled when the signal aborts and leaves the queue', async () => {
    vi.useFakeTimers();
    const monitor = monitorOf({ probe: probeOf() });
    const shared = await monitor.admit(job({ lane: 'background' }));
    const controller = new AbortController();
    const waiting = monitor.admit(job({ lane: 'background', signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const result = await waiting;
    expect(!result.ok && result.error.code).toBe('cancelled');
    if (shared.ok) shared.value.release();
    const next = await monitor.admit(job({ lane: 'background' }));
    expect(next.ok).toBe(true);
  });

  it('releases the lease when the transport throws', async () => {
    const monitor = monitorOf({ probe: probeOf({ thermal: 'serious' }) });
    const { transport } = fakeTransport(() => {
      throw new Error('socket exploded');
    });
    const adapter = adapterFor('ollama', adapterDeps(transport, {}, {}, monitor));
    await expect(adapter.generate(PROFILE, REQUEST)).rejects.toThrow('socket exploded');
    const next = await monitor.admit(job());
    expect(next.ok).toBe(true);
  });

  it('reclaims a lease that is never released', async () => {
    vi.useFakeTimers();
    const logger = newRecordingLogger();
    const monitor = createLocalRuntimeMonitor({
      clock: new TestClock(),
      probes: { probe: () => Promise.resolve(probeOf({ thermal: 'serious' })) },
      logger,
      minimumMemoryGbFor: () => 1,
    });
    const leaked = await monitor.admit(job());
    expect(leaked.ok).toBe(true);
    const waiting = monitor.admit(job());
    await vi.advanceTimersByTimeAsync(LOCAL_MODEL_ADMISSION_WAIT_MS - 1);
    expect(logger.entries.some((e) => e.message === 'lease_reclaimed')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await waiting;
    expect(result.ok).toBe(false);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(logger.entries.some((e) => e.message === 'lease_reclaimed')).toBe(true);
    expect((await monitor.admit(job())).ok).toBe(true);
  });

  it('sweepIdle returns a model after 600 seconds idle and not at 599 seconds', () => {
    const clock = new TestClock();
    const monitor = monitorOf({ probe: probeOf() }, clock);
    monitor.markUsed('ollama', 'open-x:8b');
    const start = clock.now().getTime();
    expect(monitor.sweepIdle(new Date(start + 599_000))).toEqual([]);
    expect(monitor.sweepIdle(new Date(start + 600_000))).toEqual([
      { runtime: 'ollama', modelId: 'open-x:8b' },
    ]);
    expect(monitor.sweepIdle(new Date(start + 900_000))).toEqual([]);
  });

  it('markUsed after a generate keeps the model out of the idle sweep', async () => {
    const clock = new TestClock();
    const monitor = monitorOf({ probe: probeOf() }, clock);
    const { transport } = fakeTransport(() => json({ message: { content: 'x' } }));
    const adapter = adapterFor('ollama', adapterDeps(transport, { clock }, {}, monitor));
    await adapter.generate(PROFILE, REQUEST);
    const start = clock.now().getTime();
    expect(monitor.sweepIdle(new Date(start + 599_000))).toEqual([]);
    expect(monitor.sweepIdle(new Date(start + 600_000))).toHaveLength(1);
  });
});

describe('system probes', () => {
  it('reads macOS thermal and power output through pmset', async () => {
    const commands: string[] = [];
    const probes = createSystemRuntimeProbes({
      platform: 'darwin',
      totalMemoryBytes: () => 16 * GIB,
      freeMemoryBytes: () => 8 * GIB,
      runCommand: (argv) => {
        commands.push(argv.join(' '));
        return Promise.resolve(
          ok(argv.includes('therm') ? 'CPU_Speed_Limit = 50' : "Now drawing from 'Battery Power'"),
        );
      },
      readGlob: () => Promise.resolve([]),
    });
    const probe = await probes.probe();
    expect(commands).toEqual(['pmset -g therm', 'pmset -g batt']);
    expect(probe.thermal).toBe('serious');
    expect(probe.power).toBe('battery');
    expect(parseMacThermal('nothing useful')).toBe('unknown');
  });

  it('reads Linux thermal zones and power supplies', async () => {
    const probes = createSystemRuntimeProbes({
      platform: 'linux',
      totalMemoryBytes: () => 16 * GIB,
      freeMemoryBytes: () => 8 * GIB,
      runCommand: () => Promise.resolve(err(appError('unavailable', 'none'))),
      readGlob: (pattern) =>
        Promise.resolve(pattern.includes('thermal') ? ['96000\n', '40000\n'] : ['1\n']),
    });
    const probe = await probes.probe();
    expect(probe.thermal).toBe('critical');
    expect(probe.power).toBe('ac');
  });
});

describe('external sidecar payloads', () => {
  it('fails closed with the air-gap reason when the runtime is down and calls nothing else', async () => {
    const { calls, transport } = fakeTransport(() =>
      err(appError('unavailable', 'Local runtime refused the connection')),
    );
    const fallback = vi.fn();
    const adapter = adapterFor('ollama', adapterDeps(transport));
    const result = await adapter.generate(PROFILE, {
      ...REQUEST,
      storageScope: 'external_sidecar',
    });
    expect(!result.ok && result.error.code).toBe('unavailable');
    expect(!result.ok && result.error.details?.['reason']).toBe(
      'local_runtime_unavailable_for_airgapped_sidecar',
    );
    expect(calls).toHaveLength(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('reports an unreachable runtime from health without an error', async () => {
    const { transport } = fakeTransport(() =>
      err(appError('unavailable', 'Local runtime refused the connection')),
    );
    const adapter = adapterFor('ollama', adapterDeps(transport));
    expect(await adapter.health(PROFILE)).toEqual(ok({ reachable: false, loaded: false }));
  });

  it('reports a loaded ollama model from the tags list', async () => {
    const { transport } = fakeTransport(() => json({ models: [{ name: 'open-x:8b' }] }));
    const adapter = adapterFor('ollama', adapterDeps(transport));
    expect(await adapter.health(PROFILE)).toEqual(ok({ reachable: true, loaded: true }));
  });
});

describe('OpenAI-compatible provider', () => {
  const chatReply = {
    choices: [{ message: { content: 'hi there' } }],
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  };

  function providerOf(
    options: {
      apiOn?: boolean;
      approved?: boolean;
      secret?: string | null;
      httpsReply?: Result<LoopbackResponse>;
      loopbackReply?: Result<LoopbackResponse>;
    } = {},
  ): {
    provider: OpenAiCompatibleProvider;
    secretReads: string[];
    loopbackCalls: Sent[];
    httpsCalls: { url: URL; req: LoopbackRequest }[];
    logger: ReturnType<typeof newRecordingLogger>;
  } {
    const secretReads: string[] = [];
    const httpsCalls: { url: URL; req: LoopbackRequest }[] = [];
    const loopback = fakeTransport(() => options.loopbackReply ?? json(chatReply));
    const logger = newRecordingLogger();
    const provider = new OpenAiCompatibleProvider({
      clock: new TestClock(),
      logger,
      guard: createLoopbackGuard({ env: {}, fsProbe: fsProbeOf({}) }),
      monitor: monitorOf({ probe: probeOf() }),
      loopbackTransport: loopback.transport,
      httpsTransport: (url, req) => {
        httpsCalls.push({ url, req });
        return Promise.resolve(options.httpsReply ?? json(chatReply));
      },
      toggles: { isOn: (key) => key === 'models.api' && (options.apiOn ?? true) },
      secrets: {
        get: (name) => {
          secretReads.push(name);
          const value = options.secret === undefined ? 'sk-secret-value' : options.secret;
          return Promise.resolve(
            ok(value === null ? null : ({ reveal: () => value } as unknown as SecretValue)),
          );
        },
      },
      isApprovedApiProvider: () => options.approved ?? true,
    });
    return { provider, secretReads, loopbackCalls: loopback.calls, httpsCalls, logger };
  }

  const routingParams = {
    classification: 'internal' as const,
    storageScope: 'brain' as const,
    assignedTier: 'L2' as const,
    hardwareTier: 'gb_16_32' as const,
    lane: 'background' as const,
  };

  const apiParams = {
    baseUrl: 'https://api.example.com/v1',
    credentialKey: 'models.api.key',
    temperature: 0.2,
    maxTokens: 100,
    ...routingParams,
  };

  it('maps a local completion to provider output without sending an API key', async () => {
    const { provider, loopbackCalls } = providerOf();
    const result = await provider.call(
      'local',
      'open-x:8b',
      {
        baseUrl: 'http://127.0.0.1:11434/v1',
        temperature: 0.1,
        maxTokens: 32,
        ...routingParams,
      },
      'say hi',
    );
    expect(result).toEqual(
      ok({ output: 'hi there', tokens: 7, cost: 0, outputClassification: 'internal' }),
    );
    expect(loopbackCalls[0]?.req.path).toBe('/v1/chat/completions');
    expect(loopbackCalls[0]?.req.headers?.['authorization']).toBeUndefined();
    expect(JSON.parse(loopbackCalls[0]?.req.body ?? '')).toEqual({
      model: 'open-x:8b',
      messages: [{ role: 'user', content: 'say hi' }],
      temperature: 0.1,
      max_tokens: 32,
    });
  });

  it('refuses a local base URL that names a host', async () => {
    const { provider, loopbackCalls } = providerOf();
    const result = await provider.call(
      'local',
      'm',
      { baseUrl: 'http://localhost:11434/v1', ...routingParams },
      'x',
    );
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(loopbackCalls).toHaveLength(0);
  });

  it('fails an interactive lane before the keychain fake is read', async () => {
    const { provider, secretReads, httpsCalls } = providerOf();
    const result = await provider.call('api', 'm', { ...apiParams, lane: 'interactive' }, 'x');
    expect(!result.ok && result.error.code).toBe('invariant_violated');
    expect(secretReads).toEqual([]);
    expect(httpsCalls).toHaveLength(0);
  });

  it('refuses the cursor and decision providers', async () => {
    const { provider } = providerOf();
    for (const kind of ['cursor', 'decision'] as const) {
      const result = await provider.call(kind, 'm', apiParams, 'x');
      expect(!result.ok && result.error.code).toBe('invariant_violated');
    }
  });

  it('returns toggle_off for api calls without models.api and reads no secret', async () => {
    const { provider, secretReads } = providerOf({ apiOn: false });
    const result = await provider.call('api', 'm', apiParams, 'x');
    expect(!result.ok && result.error.code).toBe('toggle_off');
    expect(secretReads).toEqual([]);
  });

  it('returns forbidden for an unapproved base URL and reads no secret', async () => {
    const { provider, secretReads } = providerOf({ approved: false });
    const result = await provider.call('api', 'm', apiParams, 'x');
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(secretReads).toEqual([]);
  });

  it('refuses a plain HTTP api base URL', async () => {
    const { provider } = providerOf();
    const result = await provider.call(
      'api',
      'm',
      { ...apiParams, baseUrl: 'http://api.example.com/v1' },
      'x',
    );
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('names the credential key, never a value, when the secret is missing', async () => {
    const { provider } = providerOf({ secret: null });
    const result = await provider.call('api', 'm', apiParams, 'x');
    expect(!result.ok && result.error.code).toBe('unavailable');
    expect(JSON.stringify(result)).toContain('models.api.key');
  });

  it('sends the bearer key to an approved HTTPS route and keeps it out of logs', async () => {
    const { provider, httpsCalls, logger } = providerOf();
    const result = await provider.call('api', 'frontier-m', apiParams, 'private prompt text');
    expect(result.ok).toBe(true);
    expect(httpsCalls[0]?.req.headers?.['authorization']).toBe('Bearer sk-secret-value');
    const logged = JSON.stringify(logger.entries);
    expect(logged).not.toContain('sk-secret-value');
    expect(logged).not.toContain('private prompt text');
    expect(logged).not.toContain('hi there');
  });

  it('returns rate_limited with the retry delay on 429 and never echoes the key', async () => {
    const { provider } = providerOf({
      httpsReply: err(
        appError('external_failed', 'Provider returned a failure status', {
          status: 429,
          retryAfterSeconds: 12,
        }),
      ),
    });
    const result = await provider.call('api', 'm', apiParams, 'x');
    expect(!result.ok && result.error.code).toBe('rate_limited');
    expect(!result.ok && result.error.details?.['retryAfterSeconds']).toBe(12);
    expect(JSON.stringify(result)).not.toContain('sk-secret-value');
  });

  it.each([
    [401, 'forbidden'],
    [403, 'forbidden'],
    [500, 'external_failed'],
  ] as const)('maps status %i to %s', async (status, code) => {
    const { provider } = providerOf({
      httpsReply: err(appError('external_failed', 'failure', { status })),
    });
    const result = await provider.call('api', 'm', apiParams, 'x');
    expect(!result.ok && result.error.code).toBe(code);
  });

  it('maps a refused local connection to unavailable and a timeout to timeout', async () => {
    const refused = providerOf({ loopbackReply: err(appError('unavailable', 'refused')) });
    const timedOut = providerOf({ loopbackReply: err(appError('timeout', 'slow')) });
    const params = { baseUrl: 'http://127.0.0.1:1/v1', ...routingParams };
    const a = await refused.provider.call('local', 'm', params, 'x');
    const b = await timedOut.provider.call('local', 'm', params, 'x');
    expect(!a.ok && a.error.code).toBe('unavailable');
    expect(!b.ok && b.error.code).toBe('timeout');
  });

  it('returns schema_mismatch for a response without usage counts', async () => {
    const { provider } = providerOf({
      loopbackReply: json({ choices: [{ message: { content: 'x' } }] }),
    });
    const result = await provider.call(
      'local',
      'm',
      { baseUrl: 'http://127.0.0.1:1/v1', ...routingParams },
      'x',
    );
    expect(!result.ok && result.error.code).toBe('schema_mismatch');
  });
});
