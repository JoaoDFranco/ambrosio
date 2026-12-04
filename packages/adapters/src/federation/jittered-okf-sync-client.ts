// SPDX-License-Identifier: Apache-2.0
// Transport for mounted team brains: jittered scheduling, conditional delta pulls and approved
// pushes. Every bundle is authenticated with an HMAC over its compressed bytes before it is
// decompressed, and the client is never part of the retrieval path: when the network fails the
// caller keeps serving its local replica.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type { FederationSyncPort, MountRef, SyncDelta } from '@ambrosio/app-federation';
import type { OkfBundle } from '@ambrosio/domain-federation';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import * as tar from 'tar';

import type { SecretStore } from '../secrets/keychain.js';

/** Default chosen: spreads scheduled syncs over fifteen minutes so mounts are not hit in lockstep. */
export const OKF_SYNC_MAX_JITTER_SECONDS = 900;

/** Default chosen: a decompressed delta above 64 MiB is treated as hostile and refused. */
export const OKF_MAX_DECOMPRESSED_BYTES = 67_108_864;

/** Default chosen: a delta carries documents and a log, so ten thousand entries is far above real use. */
export const OKF_MAX_BUNDLE_ENTRIES = 10_000;

/** Default chosen: thirty seconds per request keeps a stalled mount from holding a sync open. */
export const OKF_REQUEST_TIMEOUT_MS = 30_000;

export const OKF_HMAC_HEADER = 'X-Ambrosio-Bundle-Hmac';

export type OkfMountEndpoint = {
  readonly url: string;
  /** Lower-case dotted identifier of the mount; names the keychain entry of its key. */
  readonly mountId: string;
};

/** Pure bundle codec supplied by the server; the client never interprets bundle documents. */
export type OkfBundleCodec = {
  decode(files: ReadonlyMap<string, string>): Result<OkfBundle>;
  encode(bundle: OkfBundle): Result<ReadonlyMap<string, string>>;
};

export type ZstdCodec = {
  compress(input: Uint8Array): Promise<Buffer>;
  decompress(input: Uint8Array, maxOutputLength: number): Promise<Buffer>;
};

export type BrainPromoteApprovalPayload = {
  readonly entries: readonly {
    readonly unitKey: string;
    readonly fromScope: string;
    readonly toScope: string;
    readonly baseRev: number;
    readonly payloadHash: string;
  }[];
};

/** A consumed promotion approval bound to the outbox promotion payload (not the raw bundle bytes). */
export type PromotionPushReceipt = ApprovalReceipt & {
  readonly promotionPayload: BrainPromoteApprovalPayload;
};

/** Supplies the consumed receipt for an outbox bundle; absent receipts refuse the push. */
export interface PromotionReceiptSource {
  receiptFor(mount: MountRef, bundle: OkfBundle): Promise<Result<PromotionPushReceipt>>;
}

export type FetchLike = (
  input: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: Uint8Array;
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export type JitteredOkfSyncClientDeps = {
  readonly resolveMount: (brainId: string) => Promise<Result<OkfMountEndpoint>>;
  /** Secret store scoped to the workspace that owns the mounts. */
  readonly secrets: SecretStore;
  readonly codec: OkfBundleCodec;
  readonly fetch?: FetchLike;
  /** `null` states that the runtime lacks zstd; omitted uses the runtime's own support. */
  readonly zstd?: ZstdCodec | null;
  readonly receipts?: PromotionReceiptSource;
};

type RuntimeZstd = {
  zstdCompress?: typeof zlib.gzip;
  zstdDecompress?: typeof zlib.gunzip;
};

function runtimeZstd(): ZstdCodec | null {
  const runtime = zlib as unknown as RuntimeZstd;
  if (typeof runtime.zstdCompress !== 'function' || typeof runtime.zstdDecompress !== 'function') {
    return null;
  }
  const compress = promisify(runtime.zstdCompress) as (input: Uint8Array) => Promise<Buffer>;
  const decompress = promisify(runtime.zstdDecompress) as (
    input: Uint8Array,
    options: { maxOutputLength: number },
  ) => Promise<Buffer>;
  return {
    compress,
    decompress: (input, maxOutputLength) => decompress(input, { maxOutputLength }),
  };
}

/** Uniform jitter in `[0, 900]` seconds drawn from an injected unit-interval source. */
export function jitterSeconds(random: () => number): number {
  const unit = random();
  const bounded = Math.min(Math.max(unit, 0), 1);
  return bounded * OKF_SYNC_MAX_JITTER_SECONDS;
}

function hmacHex(key: string, bytes: Uint8Array): string {
  return createHmac('sha256', key).update(bytes).digest('hex');
}

function signatureMatches(expectedHex: string, presented: string | null): boolean {
  if (presented === null) {
    return false;
  }
  const expected = Buffer.from(expectedHex, 'utf8');
  const actual = Buffer.from(presented.trim().toLowerCase(), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function normaliseEntryPath(raw: string): Result<string> {
  if (raw.includes('\0') || raw.includes('\\') || path.posix.isAbsolute(raw)) {
    return err(appError('forbidden', 'Bundle entry path is not a safe relative path'));
  }
  const normalised = path.posix.normalize(raw);
  if (normalised === '.' || normalised === '..' || normalised.startsWith('../')) {
    return err(appError('forbidden', 'Bundle entry path escapes the bundle'));
  }
  return ok(normalised);
}

async function readTarFiles(bytes: Buffer): Promise<Result<ReadonlyMap<string, string>>> {
  const files = new Map<string, string>();
  let failure: ReturnType<typeof appError> | undefined;
  let entries = 0;
  const parser = new tar.Parser({
    preservePaths: true,
    onReadEntry(entry) {
      if (failure !== undefined) {
        entry.resume();
        return;
      }
      entries += 1;
      if (entries > OKF_MAX_BUNDLE_ENTRIES) {
        failure = appError('validation_failed', 'Bundle has too many entries');
        entry.resume();
        return;
      }
      const normalised = normaliseEntryPath(entry.path);
      if (!normalised.ok) {
        failure = normalised.error;
        entry.resume();
        return;
      }
      if (entry.type === 'Directory') {
        entry.resume();
        return;
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile') {
        failure = appError('forbidden', 'Bundle entries must be regular files');
        entry.resume();
        return;
      }
      if (files.has(normalised.value)) {
        failure = appError('validation_failed', 'Bundle contains duplicate paths');
        entry.resume();
        return;
      }
      const chunks: Buffer[] = [];
      entry.on('data', (chunk: Buffer) => chunks.push(chunk));
      entry.on('end', () => {
        files.set(normalised.value, Buffer.concat(chunks).toString('utf8'));
      });
    },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      parser.on('end', resolve);
      parser.on('error', reject);
      parser.end(bytes);
    });
  } catch (cause) {
    return err(
      appError('validation_failed', 'Bundle is not a valid tar archive', undefined, cause),
    );
  }
  if (failure !== undefined) {
    return err(failure);
  }
  return ok(files);
}

async function buildTar(files: ReadonlyMap<string, string>): Promise<Result<Buffer>> {
  const staging = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-okf-'));
  try {
    const names = [...files.keys()].sort();
    for (const name of names) {
      const safe = normaliseEntryPath(name);
      if (!safe.ok) {
        return safe;
      }
      const destination = path.join(staging, safe.value);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, files.get(name) ?? '', 'utf8');
    }
    const tarPath = path.join(staging, '..bundle.tar');
    await tar.c({ file: tarPath, cwd: staging, portable: true, noMtime: true }, names);
    return ok(await readFile(tarPath));
  } catch (cause) {
    return err(appError('unavailable', 'Could not build the bundle archive', undefined, cause));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Payload hash a promotion approval is bound to: the encoded bundle files in path order. */
export function outboxPayloadHash(files: ReadonlyMap<string, string>): string {
  return hashPayload([...files.entries()].sort(([left], [right]) => (left < right ? -1 : 1)));
}

export class JitteredOkfSyncClient implements FederationSyncPort {
  readonly #deps: JitteredOkfSyncClientDeps;

  constructor(deps: JitteredOkfSyncClientDeps) {
    this.#deps = deps;
  }

  /** The next sync time: `now` plus a uniform jitter of at most 900 seconds. */
  scheduleNext(now: Date, random: () => number): Date {
    return new Date(now.getTime() + Math.round(jitterSeconds(random) * 1000));
  }

  async fetchDelta(
    mount: MountRef,
    etag: string | null,
  ): Promise<Result<SyncDelta | 'not_modified'>> {
    const zstd = this.#zstd();
    if (zstd === null) {
      return err(appError('unavailable', 'This runtime has no zstd support for bundles'));
    }
    const endpoint = await this.#endpoint(mount);
    if (!endpoint.ok) {
      return endpoint;
    }
    const key = await this.#key(endpoint.value.mountId);
    if (!key.ok) {
      return key;
    }
    const headers: Record<string, string> = { Accept: 'application/zstd' };
    if (etag !== null) {
      headers['If-None-Match'] = etag;
    }
    const since = encodeURIComponent(etag ?? '');
    const response = await this.#request(
      `${endpoint.value.url}/bundles/delta?since=${since}`,
      'GET',
      headers,
    );
    if (!response.ok) {
      return response;
    }
    const { status, headers: responseHeaders, body } = response.value;
    if (status === 304) {
      return ok('not_modified');
    }
    if (status === 401 || status === 403) {
      return err(appError('forbidden', 'The mount refused the request'));
    }
    if (status !== 200) {
      return err(appError('unavailable', 'The mount is not serving deltas right now'));
    }
    if (!signatureMatches(hmacHex(key.value, body), responseHeaders.get(OKF_HMAC_HEADER))) {
      return err(appError('forbidden', 'Bundle signature does not match'));
    }
    const newEtag = responseHeaders.get('ETag');
    if (newEtag === null || newEtag.length === 0) {
      return err(appError('schema_mismatch', 'The mount response carries no entity tag'));
    }
    let tarBytes: Buffer;
    try {
      tarBytes = await zstd.decompress(body, OKF_MAX_DECOMPRESSED_BYTES);
    } catch (cause) {
      return err(
        appError('validation_failed', 'Bundle could not be decompressed', undefined, cause),
      );
    }
    const files = await readTarFiles(tarBytes);
    if (!files.ok) {
      return files;
    }
    const bundle = this.#deps.codec.decode(files.value);
    if (!bundle.ok) {
      return bundle;
    }
    return ok({ etag: newEtag, bundle: bundle.value });
  }

  async pushOutbox(mount: MountRef, bundle: OkfBundle): Promise<Result<{ etag: string }>> {
    if (this.#deps.receipts === undefined) {
      return err(
        appError('approval_required', 'Pushing a bundle needs a consumed promotion approval'),
      );
    }
    const receipt = await this.#deps.receipts.receiptFor(mount, bundle);
    if (!receipt.ok) {
      return receipt;
    }
    return this.push(mount, bundle, receipt.value);
  }

  /** Pushes an outbox bundle with a promotion receipt bound to its base revision and payload. */
  async push(
    mount: MountRef,
    bundle: OkfBundle,
    receipt: PromotionPushReceipt | undefined,
  ): Promise<Result<{ etag: string }>> {
    if (receipt === undefined) {
      return err(
        appError('approval_required', 'Pushing a bundle needs a consumed promotion approval'),
      );
    }
    const files = this.#deps.codec.encode(bundle);
    if (!files.ok) {
      return files;
    }
    if (receipt.payloadHash !== hashPayload(receipt.promotionPayload)) {
      return err(appError('approval_invalid', 'Approval does not match the promotion payload'));
    }
    const entry = receipt.promotionPayload.entries[0];
    if (entry === undefined) {
      return err(appError('approval_invalid', 'Promotion approval has no entries'));
    }
    if (entry.payloadHash !== outboxPayloadHash(files.value)) {
      return err(appError('approval_invalid', 'Approval does not match the bundle to push'));
    }
    const baseRev = entry.baseRev;
    const zstd = this.#zstd();
    if (zstd === null) {
      return err(appError('unavailable', 'This runtime has no zstd support for bundles'));
    }
    const endpoint = await this.#endpoint(mount);
    if (!endpoint.ok) {
      return endpoint;
    }
    const key = await this.#key(endpoint.value.mountId);
    if (!key.ok) {
      return key;
    }
    const tarBytes = await buildTar(files.value);
    if (!tarBytes.ok) {
      return tarBytes;
    }
    const body = await zstd.compress(tarBytes.value);
    const response = await this.#request(
      `${endpoint.value.url}/bundles`,
      'PUT',
      {
        'Content-Type': 'application/zstd',
        'If-Match': `"${baseRev}"`,
        [OKF_HMAC_HEADER]: hmacHex(key.value, body),
      },
      body,
    );
    if (!response.ok) {
      return response;
    }
    const { status, headers } = response.value;
    if (status === 412) {
      return err(appError('conflict', 'The mount has moved past the base revision'));
    }
    if (status === 401 || status === 403) {
      return err(appError('forbidden', 'The mount refused the push'));
    }
    if (status < 200 || status >= 300) {
      return err(appError('unavailable', 'The mount did not accept the push'));
    }
    const etag = headers.get('ETag');
    if (etag === null || etag.length === 0) {
      return err(appError('schema_mismatch', 'The mount response carries no entity tag'));
    }
    return ok({ etag });
  }

  #zstd(): ZstdCodec | null {
    return this.#deps.zstd === undefined ? runtimeZstd() : this.#deps.zstd;
  }

  async #endpoint(mount: MountRef): Promise<Result<OkfMountEndpoint>> {
    const endpoint = await this.#deps.resolveMount(mount.brainId);
    if (!endpoint.ok) {
      return endpoint;
    }
    let url: URL;
    try {
      url = new URL(endpoint.value.url);
    } catch {
      return err(appError('validation_failed', 'The mount URL is not valid'));
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      return err(
        appError('forbidden', 'Mounts are reached over https without embedded credentials'),
      );
    }
    return ok({
      url: endpoint.value.url.replace(/\/+$/, ''),
      mountId: endpoint.value.mountId,
    });
  }

  async #key(mountId: string): Promise<Result<string>> {
    const secret = await this.#deps.secrets.get(`federation.${mountId}`);
    if (!secret.ok) {
      return secret;
    }
    if (secret.value === null) {
      return err(appError('forbidden', 'No signing key is stored for this mount'));
    }
    return ok(secret.value.reveal());
  }

  async #request(
    url: string,
    method: string,
    headers: Readonly<Record<string, string>>,
    body?: Uint8Array,
  ): Promise<
    Result<{
      readonly status: number;
      readonly headers: { get(name: string): string | null };
      readonly body: Buffer;
    }>
  > {
    const send = this.#deps.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OKF_REQUEST_TIMEOUT_MS);
    try {
      const response = await send(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      return ok({ status: response.status, headers: response.headers, body: bytes });
    } catch {
      return err(appError('unavailable', 'The mount could not be reached'));
    } finally {
      clearTimeout(timer);
    }
  }
}
