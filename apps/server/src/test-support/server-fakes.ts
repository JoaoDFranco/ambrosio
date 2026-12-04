// SPDX-License-Identifier: Apache-2.0
// Deterministic stand-ins for the machine, shared by the composition-root tests: a fixed clock,
// in-memory registry files and keychain, and a database pool that answers the session checks and
// records what it was asked.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ensureWorkspaceRoot } from '@ambrosio/adapters/fs';
import { Git, type GitRunner } from '@ambrosio/adapters/git';
import type { PgPoolLike } from '@ambrosio/adapters/postgres';
import { SecretValue, type SecretStore } from '@ambrosio/adapters/secrets';
import { workspaceDatabaseName, workspaceRootPath } from '@ambrosio/domain-platform';
import { appError, err, ok, type Clock } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import { loadConfig, type LoadedConfig } from '../config.js';
import type { AdapterOverrides } from '../container.js';
import type { PoolFactory } from '../container/pools.js';
import { FileWorkspaceRegistryStore } from '../container/registry-store.js';
import type { RegistryFiles, WorkspaceSecretStoreFactory } from '../container/slots.js';
import { EXPECTED_SCHEMA_VERSION } from '../startup.js';

export class FixedClock implements Clock {
  private current: Date;

  constructor(start: Date = new Date('2026-03-01T09:00:00.000Z')) {
    this.current = start;
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export type TempHome = { readonly home: string; remove(): Promise<void> };

export async function createTempHome(): Promise<TempHome> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-server-'));
  return { home, remove: () => rm(home, { recursive: true, force: true }) };
}

export async function loadTestConfig(home: string): Promise<LoadedConfig> {
  const loaded = await loadConfig({
    env: { AMBROSIO_HOME: home },
    readFile: () => Promise.resolve(err(appError('not_found', 'missing'))),
    homeDirOverride: path.join(home, 'user'),
  });
  if (!loaded.ok) {
    throw new Error(`the test configuration did not load: ${loaded.error.message}`);
  }
  return loaded.value;
}

export type MemoryFiles = RegistryFiles & {
  readonly contents: Map<string, string>;
};

export function createMemoryFiles(): MemoryFiles {
  const contents = new Map<string, string>();
  const revisions = new Map<string, number>();
  let tick = 1;
  return {
    contents,
    readText: (target) => Promise.resolve(ok(contents.get(target) ?? null)),
    modifiedMs: (target) => Promise.resolve(ok(revisions.get(target) ?? null)),
    writeAtomic: (target, data) => {
      contents.set(target, data);
      revisions.set(target, tick);
      tick += 1;
      return Promise.resolve(ok(undefined));
    },
    realpath: (target) => Promise.resolve(ok(target)),
  };
}

export type RecordedSecretStore = {
  readonly factory: WorkspaceSecretStoreFactory;
  readonly created: WorkspaceSlug[];
};

/** Hands every workspace a store that holds a login password for each database role. */
export function createMemorySecretStores(): RecordedSecretStore {
  const created: WorkspaceSlug[] = [];
  const factory: WorkspaceSecretStoreFactory = (slug) => {
    created.push(slug);
    const values = new Map<string, string>();
    const store: SecretStore = {
      get: (name) => {
        const value = name.startsWith('db.role.') ? `pw-${slug}-${name}` : values.get(name);
        return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
      },
      has: (name) => Promise.resolve(ok(name.startsWith('db.role.') || values.has(name))),
      set: (name, value) => {
        values.set(name, value);
        return Promise.resolve(ok(undefined));
      },
      delete: (name) => {
        values.delete(name);
        return Promise.resolve(ok(undefined));
      },
    };
    return store;
  };
  return { factory, created };
}

/** The brain identity every recording pool reports for the workspace it is asked about. */
export const BRAIN_WORKSPACE_ID = '0191a2b3-0000-7000-8000-000000000001';

export type RecordedPool = {
  readonly applicationName: string;
  readonly database: string;
  readonly user: string;
  readonly statements: string[];
  ended: number;
};

type PoolConfig = Parameters<PoolFactory>[0];

export type RecordingPools = {
  readonly factory: PoolFactory;
  readonly pools: RecordedPool[];
  /** Ordered `opened:<application>` and `ended:<application>` entries. */
  readonly events: string[];
  /** Answer for `SHOW max_connections`. */
  maxConnections: number;
  /** Personal-layer settings the pools report for every workspace, by key. */
  readonly settings: Record<string, unknown>;
  /** Called with every statement any pool receives, in order. */
  onStatement: (text: string) => void;
};

/**
 * Pools that behave like a database whose roles are all correctly configured: the session check
 * reports the login as a non-superuser, and every other statement returns no rows.
 */
export function createRecordingPools(): RecordingPools {
  const pools: RecordedPool[] = [];
  const events: string[] = [];
  const state: RecordingPools = {
    pools,
    events,
    maxConnections: 100,
    settings: {},
    onStatement: () => undefined,
    factory: (config: PoolConfig): PgPoolLike => {
      const recorded: RecordedPool = {
        applicationName: config.application_name ?? '',
        database: config.database ?? '',
        user: config.user ?? '',
        statements: [],
        ended: 0,
      };
      pools.push(recorded);
      events.push(`opened:${recorded.applicationName}`);
      const answer = (
        text: string,
        parameters: readonly unknown[],
      ): { command: string; rowCount: number; rows: unknown[] } => {
        recorded.statements.push(text.replace(/\s+/g, ' ').trim());
        state.onStatement(text);
        let rows: unknown[] = [];
        if (text.includes('rolsuper')) {
          rows = [{ rolsuper: false, who: config.user }];
        } else if (text.includes('flyway_schema_history')) {
          rows = [{ version: EXPECTED_SCHEMA_VERSION, success: true, installed_rank: 1 }];
        } else if (text.includes('pg_has_role')) {
          rows = [{ holds_role: true }];
        } else if (text.includes('max_connections')) {
          rows = [{ max_connections: String(state.maxConnections) }];
        } else if (text.includes('transaction_read_only')) {
          rows = [{ transaction_read_only: 'on' }];
        } else if (text.includes('current_user')) {
          rows = [{ current_user: config.user }];
        } else if (text.includes('from "brain"."workspace"')) {
          rows = [
            {
              id: BRAIN_WORKSPACE_ID,
              slug: typeof parameters[0] === 'string' ? parameters[0] : '',
              name: 'Workspace',
              default_classification: 'internal',
              created_at: new Date('2026-01-01T00:00:00.000Z'),
            },
          ];
        } else if (text.includes('from "public"."setting"')) {
          rows = Object.entries(state.settings).map(([key, value]) => ({
            key,
            value,
            set_by_layer: 'personal',
          }));
        }
        return { command: 'SELECT', rowCount: rows.length, rows };
      };
      const client = {
        query: (text: unknown, parameters?: readonly unknown[]) => {
          if (typeof text !== 'string') {
            throw new Error('the recording pool does not stream cursors');
          }
          return Promise.resolve(answer(text, parameters ?? []));
        },
        release: (): void => undefined,
      };
      const pool = {
        connect: () => Promise.resolve(client),
        end: () => {
          recorded.ended += 1;
          events.push(`ended:${recorded.applicationName}`);
          return Promise.resolve();
        },
      };
      return pool as unknown as PgPoolLike;
    },
  };
  return state;
}

export type ServerFakes = {
  readonly clock: FixedClock;
  readonly files: MemoryFiles;
  readonly secrets: RecordedSecretStore;
  readonly pools: RecordingPools;
  readonly overrides: AdapterOverrides;
};

let sequence = 0;

export function createServerFakes(extra: AdapterOverrides = {}): ServerFakes {
  const clock = new FixedClock();
  const files = createMemoryFiles();
  const secrets = createMemorySecretStores();
  const pools = createRecordingPools();
  const overrides: AdapterOverrides = {
    clock,
    randomBytes: (size) => {
      sequence += 1;
      return new Uint8Array(size).fill(sequence % 251);
    },
    platform: 'linux',
    cwd: os.tmpdir(),
    logDestination: { write: () => undefined },
    createPool: pools.factory,
    secretStore: secrets.factory,
    files,
    runtimeProbes: {
      probe: () =>
        Promise.resolve({
          totalMemoryBytes: 32 * 1024 ** 3,
          freeMemoryBytes: 16 * 1024 ** 3,
          gpuMemoryBytes: null,
          thermal: 'nominal',
          power: 'ac',
        }),
    },
    cursorCliPresent: () => Promise.resolve(false),
    fetch: () => Promise.reject(new Error('the network is not available in tests')),
    sleep: () => Promise.resolve(),
    ...extra,
  };
  return { clock, files, secrets, pools, overrides };
}

/** Registers hibernated workspaces, the first one as the default, through the real registry store. */
export async function registerTestWorkspaces(
  files: RegistryFiles,
  home: string,
  slugs: readonly string[],
): Promise<void> {
  for (const slug of slugs) {
    const root = await ensureWorkspaceRoot(home, slug);
    if (!root.ok) {
      throw new Error(`the test workspace root was not created: ${root.error.message}`);
    }
  }
  const store = new FileWorkspaceRegistryStore(home, files);
  const written = await store.write(
    {
      version: 1,
      defaultSlug: slugs[0] ?? null,
      workspaces: slugs.map((slug) => ({
        slug,
        displayName: `Workspace ${slug}`,
        root: workspaceRootPath(home, slug),
        databaseName: workspaceDatabaseName(slug),
        keychainPrefix: `com.ambrosio.ws.${slug}`,
        repoRealpaths: [],
        state: 'hibernated' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
      })),
    },
    0,
  );
  if (!written.ok) {
    throw new Error(`the test registry was not written: ${written.error.message}`);
  }
}

export type FakeGit = {
  readonly git: Git;
  /** One `<subcommand> <repo directory>` entry per git invocation. */
  readonly calls: string[];
  readonly repositories: Set<string>;
};

export const FAKE_HEAD = 'a'.repeat(40);

/** A git that keeps repositories in memory: `init` creates one and `rev-parse` finds only those. */
export function createFakeGit(): FakeGit {
  const calls: string[] = [];
  const repositories = new Set<string>();
  const run: GitRunner = (spec) => {
    const directory = spec.args[1] ?? '';
    const subcommand = spec.args[spec.args.indexOf('protocol.ext.allow=never') + 1] ?? '';
    calls.push(`${subcommand} ${directory}`);
    if (subcommand === 'init') {
      repositories.add(directory);
    }
    if (subcommand === 'rev-parse' && !repositories.has(directory)) {
      return Promise.resolve(err(appError('external_failed', 'not a git repository')));
    }
    return Promise.resolve(
      ok({
        exitCode: 0,
        stdout: subcommand === 'rev-parse' ? `${FAKE_HEAD}\n` : '',
        stderr: '',
        durationMs: 0,
      }),
    );
  };
  return { git: new Git({ run }), calls, repositories };
}
