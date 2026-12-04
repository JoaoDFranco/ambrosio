// SPDX-License-Identifier: Apache-2.0
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';

import type { MountRef } from '@ambrosio/app-federation';
import type { OkfBundle } from '@ambrosio/domain-federation';
import { appError, err, hashPayload, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import * as tar from 'tar';
import { describe, expect, it, vi } from 'vitest';

import { SecretValue, type SecretStore } from '../secrets/keychain.js';

import {
  JitteredOkfSyncClient,
  OKF_HMAC_HEADER,
  OKF_SYNC_MAX_JITTER_SECONDS,
  jitterSeconds,
  outboxPayloadHash,
  type FetchLike,
  type OkfBundleCodec,
  type BrainPromoteApprovalPayload,
  type PromotionPushReceipt,
  type ZstdCodec,
} from './jittered-okf-sync-client.js';

const KEY = 'fake-mount-key-0001';
const MOUNT: MountRef = {
  brainId: 'team:platform',
  accessMode: 'read_write',
};
const ENDPOINT = { url: 'https://brain.example.test/mounts/platform/', mountId: 'platform' };
const GENERATED_AT = '2026-01-15T12:00:00.000Z' as Iso8601;

const zstdCompress = promisify(
  zlib.zstdCompress as unknown as (
    input: Uint8Array,
    cb: (e: Error | null, r: Buffer) => void,
  ) => void,
);
const zstdDecompress = promisify(
  zlib.zstdDecompress as unknown as (
    input: Uint8Array,
    cb: (e: Error | null, r: Buffer) => void,
  ) => void,
);

const realZstd: ZstdCodec = {
  compress: (input) => zstdCompress(input),
  decompress: (input) => zstdDecompress(input),
};

function bundleOf(label: string): OkfBundle {
  return {
    brainId: MOUNT.brainId,
    generatedAt: GENERATED_AT,
    documents: [],
    logEntries: [{ at: GENERATED_AT, changesetId: label, summary: label }],
  } as unknown as OkfBundle;
}

const codec: OkfBundleCodec = {
  decode(files) {
    const label = files.get('log.md');
    return label === undefined ? err(appError('validation_failed', 'no log')) : ok(bundleOf(label));
  },
  encode(bundle) {
    return ok(new Map([['log.md', bundle.logEntries[0]?.summary ?? '']]));
  },
};

function secrets(value: string | null): SecretStore {
  return {
    get: (name) => {
      expect(name).toBe('federation.platform');
      return Promise.resolve(ok(value === null ? null : new SecretValue(value)));
    },
    has: () => Promise.resolve(ok(value !== null)),
    set: () => Promise.resolve(ok(undefined)),
    delete: () => Promise.resolve(ok(undefined)),
  };
}

async function tarOf(files: Record<string, string>, root?: string): Promise<Buffer> {
  const dir = root ?? (await mkdtemp(path.join(os.tmpdir(), 'amb-okf-test-')));
  const names: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    names.push(name);
  }
  const file = path.join(dir, '..bundle.tar');
  await tar.c({ file, cwd: dir, portable: true, preservePaths: true }, names);
  return readFile(file);
}

function sign(bytes: Uint8Array, key = KEY): string {
  return createHmac('sha256', key).update(bytes).digest('hex');
}

type Reply = { status: number; headers?: Record<string, string>; body?: Uint8Array };

function fetchReplying(reply: Reply | (() => never)): {
  fetch: FetchLike;
  calls: { url: string; init: Parameters<FetchLike>[1] }[];
} {
  const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    if (typeof reply === 'function') {
      return reply();
    }
    const headers = new Map(
      Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return Promise.resolve({
      status: reply.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      arrayBuffer: () => {
        const body = reply.body ?? new Uint8Array();
        return Promise.resolve(
          body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        );
      },
    });
  };
  return { fetch, calls };
}

function client(
  fetch: FetchLike,
  extra: Partial<ConstructorParameters<typeof JitteredOkfSyncClient>[0]> = {},
): JitteredOkfSyncClient {
  return new JitteredOkfSyncClient({
    resolveMount: () => Promise.resolve(ok(ENDPOINT)),
    secrets: secrets(KEY),
    codec,
    fetch,
    zstd: realZstd,
    ...extra,
  });
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('JitteredOkfSyncClient scheduling', () => {
  it('keeps the jitter within 0 to 900 seconds for a thousand seeded draws', () => {
    const random = seeded(42);
    const instance = client(fetchReplying({ status: 200 }).fetch);
    const now = new Date('2026-01-15T12:00:00.000Z');
    let sawEarly = false;
    let sawLate = false;
    for (let draw = 0; draw < 1000; draw += 1) {
      const next = instance.scheduleNext(now, random);
      const offset = (next.getTime() - now.getTime()) / 1000;
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(OKF_SYNC_MAX_JITTER_SECONDS);
      sawEarly ||= offset < 100;
      sawLate ||= offset > 800;
    }
    expect(sawEarly && sawLate).toBe(true);
    expect(jitterSeconds(() => 0)).toBe(0);
    expect(jitterSeconds(() => 1)).toBe(900);
  });
});

describe('JitteredOkfSyncClient.fetchDelta', () => {
  it('pulls a verified delta with the entity tag as the cursor and decodes the bundle', async () => {
    const compressed = await realZstd.compress(await tarOf({ 'log.md': 'delta-one' }));
    const { fetch, calls } = fetchReplying({
      status: 200,
      headers: { ETag: '"rev-8"', [OKF_HMAC_HEADER]: sign(compressed) },
      body: compressed,
    });
    const result = await client(fetch).fetchDelta(MOUNT, '"rev-7"');
    expect(result).toEqual({ ok: true, value: { etag: '"rev-8"', bundle: bundleOf('delta-one') } });
    expect(calls[0]?.url).toBe(
      `https://brain.example.test/mounts/platform/bundles/delta?since=${encodeURIComponent('"rev-7"')}`,
    );
    expect(calls[0]?.init.headers['If-None-Match']).toBe('"rev-7"');
    expect(calls[0]?.init.method).toBe('GET');
  });

  it('reports not modified on 304 so the caller keeps its cursor', async () => {
    const { fetch } = fetchReplying({ status: 304 });
    expect(await client(fetch).fetchDelta(MOUNT, '"rev-7"')).toEqual({
      ok: true,
      value: 'not_modified',
    });
  });

  it('refuses a signature mismatch before decompressing anything', async () => {
    const compressed = await realZstd.compress(await tarOf({ 'log.md': 'tampered' }));
    const decompress = vi.fn(() => Promise.resolve(Buffer.alloc(0)));
    const { fetch } = fetchReplying({
      status: 200,
      headers: { ETag: '"rev-9"', [OKF_HMAC_HEADER]: sign(compressed, 'a-different-key') },
      body: compressed,
    });
    const result = await client(fetch, {
      zstd: { compress: (input) => realZstd.compress(input), decompress },
    }).fetchDelta(MOUNT, null);
    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(decompress).not.toHaveBeenCalled();
  });

  it('refuses a response with no signature header', async () => {
    const compressed = await realZstd.compress(await tarOf({ 'log.md': 'unsigned' }));
    const { fetch } = fetchReplying({
      status: 200,
      headers: { ETag: '"rev-9"' },
      body: compressed,
    });
    expect(await client(fetch).fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('refuses a bundle whose archive entries traverse upward', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'amb-okf-slip-'));
    const child = path.join(parent, 'child');
    await mkdir(child);
    await writeFile(path.join(parent, 'evil.md'), 'escape');
    const file = path.join(parent, 'slip.tar');
    await tar.c({ file, cwd: child, portable: true, preservePaths: true }, ['../evil.md']);
    const compressed = await realZstd.compress(await readFile(file));
    const { fetch } = fetchReplying({
      status: 200,
      headers: { ETag: '"rev-1"', [OKF_HMAC_HEADER]: sign(compressed) },
      body: compressed,
    });
    expect(await client(fetch).fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('returns unavailable when the network fails and when the runtime lacks zstd', async () => {
    const failing = fetchReplying(() => {
      throw new Error('offline');
    });
    expect(await client(failing.fetch).fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    const server = fetchReplying({ status: 503 });
    expect(await client(server.fetch).fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    const noZstd = fetchReplying({ status: 200 });
    expect(await client(noZstd.fetch, { zstd: null }).fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    expect(noZstd.calls).toHaveLength(0);
  });

  it('refuses a mount without https or without a stored key', async () => {
    const { fetch, calls } = fetchReplying({ status: 200 });
    const plain = client(fetch, {
      resolveMount: () => Promise.resolve(ok({ ...ENDPOINT, url: 'http://brain.example.test' })),
    });
    expect(await plain.fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    const keyless = client(fetch, { secrets: secrets(null) });
    expect(await keyless.fetchDelta(MOUNT, null)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(calls).toHaveLength(0);
  });
});

describe('JitteredOkfSyncClient push', () => {
  const bundle = bundleOf('outbox-one');
  const files = new Map([['log.md', 'outbox-one']]);

  const promotionPayload: BrainPromoteApprovalPayload = {
    entries: [
      {
        unitKey: 'unit-one',
        fromScope: 'team:source',
        toScope: 'team:platform',
        baseRev: 7,
        payloadHash: outboxPayloadHash(files),
      },
    ],
  };

  function receipt(overrides: Partial<PromotionPushReceipt> = {}): PromotionPushReceipt {
    const payload = overrides.promotionPayload ?? promotionPayload;
    return {
      approvalId: 'approval-1',
      payloadHash: hashPayload(payload),
      consumedAt: GENERATED_AT,
      promotionPayload: payload,
      ...overrides,
    };
  }

  it('refuses a push without a consumed promotion receipt', async () => {
    const { fetch, calls } = fetchReplying({ status: 200, headers: { ETag: '"rev-8"' } });
    const instance = client(fetch);
    expect(await instance.push(MOUNT, bundle, undefined)).toMatchObject({
      ok: false,
      error: { code: 'approval_required' },
    });
    expect(await instance.pushOutbox(MOUNT, bundle)).toMatchObject({
      ok: false,
      error: { code: 'approval_required' },
    });
    expect(
      await instance.push(MOUNT, bundle, receipt({ payloadHash: 'sha256:other' })),
    ).toMatchObject({ ok: false, error: { code: 'approval_invalid' } });
    expect(calls).toHaveLength(0);
  });

  it('sends a signed PUT with If-Match and maps 412 to conflict', async () => {
    const accepted = fetchReplying({ status: 200, headers: { ETag: '"rev-8"' } });
    const result = await client(accepted.fetch).push(MOUNT, bundle, receipt());
    expect(result).toEqual({ ok: true, value: { etag: '"rev-8"' } });
    const call = accepted.calls[0];
    expect(call?.init.method).toBe('PUT');
    expect(call?.init.headers['If-Match']).toBe('"7"');
    expect(call?.init.body).toBeDefined();
    expect(call?.init.headers[OKF_HMAC_HEADER]).toBe(sign(call?.init.body ?? new Uint8Array()));

    const stale = fetchReplying({ status: 412 });
    expect(await client(stale.fetch).push(MOUNT, bundle, receipt())).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  it('pushes through the port only with a receipt supplied by the receipt source', async () => {
    const accepted = fetchReplying({ status: 200, headers: { ETag: '"rev-9"' } });
    const baseEntry = promotionPayload.entries[0];
    if (baseEntry === undefined) {
      throw new Error('test promotion payload has no entry');
    }
    const source = {
      receiptFor: (): Promise<Result<PromotionPushReceipt>> =>
        Promise.resolve(
          ok(
            receipt({
              promotionPayload: {
                entries: [{ ...baseEntry, baseRev: 8 }],
              },
            }),
          ),
        ),
    };
    const result = await client(accepted.fetch, { receipts: source }).pushOutbox(MOUNT, bundle);
    expect(result).toEqual({ ok: true, value: { etag: '"rev-9"' } });
    expect(accepted.calls[0]?.init.headers['If-Match']).toBe('"8"');
  });

  it('returns unavailable when the network fails during a push', async () => {
    const failing = fetchReplying(() => {
      throw new Error('offline');
    });
    expect(await client(failing.fetch).push(MOUNT, bundle, receipt())).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
  });
});
