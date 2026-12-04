// SPDX-License-Identifier: Apache-2.0
// The replaceable edges of the composition root. Every value that touches the machine (time,
// randomness, the keychain, the filesystem, process probes, database pools) is reached through
// one slot so tests and the offline dev mode swap adapters without replacing any service.

import {
  createNodeSystemProbeDeps,
  createSystemRuntimeProbes,
  type RuntimeProbes,
} from '@ambrosio/adapters/local-models';
import { writeFileAtomic } from '@ambrosio/adapters/fs';
import { Git } from '@ambrosio/adapters/git';
import {
  createWorkspaceSecretStore,
  type SecretStore,
  type SecretStoreOptions,
} from '@ambrosio/adapters/secrets';
import { SystemClock, runProcess, type CreateLoggerOptions } from '@ambrosio/adapters/system';
import type { WorkspaceProvisioner } from '@ambrosio/app-platform';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_ADAPTER_FACTORIES, type AdapterFactories } from './adapter-set.js';
import { ExternalProvisioner } from './external-provisioner.js';
import type { PoolFactory } from './pools.js';

/** Reads the small text files the supervisor owns; a missing file reads as `null`. */
export type RegistryFiles = {
  readText(target: string): Promise<Result<string | null>>;
  modifiedMs(target: string): Promise<Result<number | null>>;
  writeAtomic(target: string, data: string, mode: number): Promise<Result<void>>;
  /** Resolves a path to its canonical form, following symbolic links. */
  realpath(target: string): Promise<Result<string>>;
};

export type WorkspaceSecretStoreFactory = (
  slug: WorkspaceSlug,
  options: SecretStoreOptions,
) => SecretStore;

export type CursorCliProbe = () => Promise<boolean>;

export type AdapterSlots = {
  readonly clock: Clock;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly platform: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly logDestination: CreateLoggerOptions['destination'];
  /** Replaces the `pg` pool constructor; `undefined` opens real pools. */
  readonly createPool: PoolFactory | undefined;
  readonly secretStore: WorkspaceSecretStoreFactory;
  readonly files: RegistryFiles;
  readonly runtimeProbes: RuntimeProbes;
  readonly cursorCliPresent: CursorCliProbe;
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly adapters: AdapterFactories;
  readonly provisioner: WorkspaceProvisioner;
  readonly git: Git;
  readonly corePackDir: string;
  readonly coreVersion: string;
  readonly timeZone: string;
};

export type AdapterOverrides = Partial<AdapterSlots>;

/** The core pack version this build ships; packs declare the range they accept. */
export const CORE_VERSION = '1.1.0' as const;

const CORE_PACK_SEARCH_DEPTH = 6;

/** Walks up from this module to the first `packs/core` directory, in a checkout or a build. */
function locateCorePackDir(start: string): string {
  let current = start;
  for (let depth = 0; depth < CORE_PACK_SEARCH_DEPTH; depth += 1) {
    const candidate = path.join(current, 'packs', 'core');
    if (existsSync(path.join(candidate, 'pack.yaml'))) {
      return candidate;
    }
    current = path.dirname(current);
  }
  return path.join(start, 'packs', 'core');
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export const nodeRegistryFiles: RegistryFiles = {
  async readText(target: string): Promise<Result<string | null>> {
    try {
      return ok(await readFile(target, 'utf8'));
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT') {
        return ok(null);
      }
      return err(appError('external_failed', 'A registry file could not be read', {}, cause));
    }
  },
  async modifiedMs(target: string): Promise<Result<number | null>> {
    try {
      return ok((await stat(target)).mtimeMs);
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT') {
        return ok(null);
      }
      return err(appError('external_failed', 'A registry file could not be inspected', {}, cause));
    }
  },
  writeAtomic(target: string, data: string, mode: number): Promise<Result<void>> {
    return writeFileAtomic(target, data, { mode });
  },
  async realpath(target: string): Promise<Result<string>> {
    try {
      return ok(await realpath(target));
    } catch (cause) {
      return err(appError('not_found', 'The path could not be resolved', {}, cause));
    }
  },
};

/** Reads every file that matches a pattern whose only wildcard is one directory segment. */
async function readOneStarGlob(pattern: string): Promise<readonly string[]> {
  const starIndex = pattern.indexOf('*');
  if (starIndex < 0) {
    return [];
  }
  const parent = path.dirname(pattern.slice(0, starIndex + 1));
  const segmentPrefix = path.basename(pattern.slice(0, starIndex + 1)).replace(/\*$/, '');
  const rest = pattern.slice(starIndex + 1);
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    return [];
  }
  const contents: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith(segmentPrefix)) {
      continue;
    }
    try {
      contents.push(await readFile(path.join(parent, entry) + rest, 'utf8'));
    } catch {
      continue;
    }
  }
  return contents;
}

async function probeCursorCli(): Promise<boolean> {
  const result = await runProcess({
    command: 'cursor-agent',
    args: ['--version'],
    cwd: os.tmpdir(),
    timeoutMs: 5_000,
  });
  return result.ok;
}

/** Slots backed by the real machine. */
export function defaultAdapterSlots(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AdapterSlots {
  return {
    clock: new SystemClock(),
    randomBytes: (size) => new Uint8Array(nodeRandomBytes(size)),
    platform: process.platform,
    env,
    cwd: process.cwd(),
    logDestination: undefined,
    createPool: undefined,
    secretStore: createWorkspaceSecretStore,
    files: nodeRegistryFiles,
    runtimeProbes: createSystemRuntimeProbes(createNodeSystemProbeDeps(readOneStarGlob)),
    cursorCliPresent: probeCursorCli,
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    adapters: DEFAULT_ADAPTER_FACTORIES,
    provisioner: new ExternalProvisioner(),
    git: new Git(),
    corePackDir: locateCorePackDir(import.meta.dirname),
    coreVersion: CORE_VERSION,
    timeZone: env['TZ'] ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function resolveSlots(overrides: AdapterOverrides | undefined): AdapterSlots {
  const defaults = defaultAdapterSlots(overrides?.env ?? process.env);
  return { ...defaults, ...(overrides ?? {}) };
}
