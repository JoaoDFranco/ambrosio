// SPDX-License-Identifier: Apache-2.0
import process from 'node:process';

import { createWorkspaceSecretStore, type SecretStore } from '@ambrosio/adapters/secrets';
import { ok, type AppError, type Clock, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { ApiClient } from './client.js';
import { createApiClient } from './client.js';
import type { HomeConfigData } from './config.js';
import {
  loadConfig,
  readSessionToken,
  resolveHome,
  resolveServerUrl,
  resolveWorkspace,
} from './config.js';
import type { CliOutput, OutputStream } from './output.js';
import { createOutput } from './output.js';

export type ExecRequest = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
  readonly env?: NodeJS.ProcessEnv;
  /** When set, the exec implementation must stream this regular file to the child stdin. */
  readonly stdinFilePath?: string;
  /** Open read-only file descriptor for stdin; must not be combined with `stdinFilePath`. */
  readonly stdinFileDescriptor?: number;
};

export type ExecOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

/**
 * Runs external programs for the CLI. Every implementation must stream `ExecRequest.stdinFilePath`
 * into the child stdin when that field is set (`createCliExec` in the shipped binary does this).
 */
export type ExecFn = (req: ExecRequest) => Promise<Result<ExecOutput>>;

export type GlobalOptions = {
  readonly json: boolean;
  readonly server?: string | undefined;
  /** Value of the global `--workspace` option, when given. */
  readonly workspace?: string | undefined;
};

export type SleepFn = (ms: number) => Promise<void>;

export type CliContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  config(): Promise<Result<HomeConfigData>>;
  readonly output: CliOutput;
  client(): Promise<Result<ApiClient>>;
  /** Client routed to one named workspace instead of the selected one. */
  clientFor(slug: WorkspaceSlug): Promise<Result<ApiClient>>;
  readonly exec: ExecFn;
  readonly fetch: typeof fetch;
  readonly now: Clock;
  readonly sleep: SleepFn;
  readonly stdin?: NodeJS.ReadStream;
  configure(globals: GlobalOptions): void;
  resolvedServerBase(): Promise<Result<string, AppError>>;
  /** Workspace the command acts on: the `--workspace` flag, then the environment, then the home config. */
  workspace(): Promise<Result<WorkspaceSlug, AppError>>;
  /** Keychain store scoped to one workspace; the same store the server's role pools read. */
  secretStore(slug: WorkspaceSlug): SecretStore;
};

export type CommandModule = {
  readonly name: string;
  register(program: Command, ctx: CliContext): void;
};

type CreateCliContextDeps = {
  readonly env: NodeJS.ProcessEnv;
  readonly osHomeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly isTty: boolean;
  readonly fetch: typeof fetch;
  readonly exec: ExecFn;
  readonly now: Clock;
  readonly sleep?: SleepFn;
  readonly stdin?: NodeJS.ReadStream;
  /** Replaces the OS keychain store; tests inject an in-memory one. */
  readonly secretStoreFor?: (slug: WorkspaceSlug) => SecretStore;
};

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function createCliContext(deps: CreateCliContextDeps): CliContext {
  const homeDir = resolveHome(deps.env, deps.osHomeDir);
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? defaultSleep;
  let globals: GlobalOptions = { json: false, server: undefined, workspace: undefined };
  const cachedClients = new Map<string, Promise<Result<ApiClient>>>();

  const isNoColor = (): boolean =>
    deps.env['NO_COLOR'] !== undefined && deps.env['NO_COLOR'] !== '';

  let output: CliOutput = createOutput({
    json: false,
    stdout: deps.stdout,
    stderr: deps.stderr,
    isTty: deps.isTty,
    noColor: isNoColor(),
  });

  function rebuildOutput(): void {
    output = createOutput({
      json: globals.json,
      stdout: deps.stdout,
      stderr: deps.stderr,
      isTty: deps.isTty,
      noColor: isNoColor(),
    });
  }

  async function buildClient(selected: WorkspaceSlug | undefined): Promise<Result<ApiClient>> {
    const cfgResult = await loadConfig(homeDir);
    if (!cfgResult.ok) {
      return cfgResult;
    }
    const baseResult = resolveServerUrl({
      flag: globals.server,
      env: deps.env,
      config: cfgResult.value,
    });
    if (!baseResult.ok) {
      return baseResult;
    }
    const slugResult: Result<WorkspaceSlug, AppError> =
      selected !== undefined
        ? ok(selected)
        : resolveWorkspace({
            flag: globals.workspace,
            env: deps.env,
            homeConfig: cfgResult.value,
          });
    if (!slugResult.ok) {
      return slugResult;
    }
    const tokenResult = await readSessionToken(homeDir, slugResult.value);
    if (!tokenResult.ok) {
      return tokenResult;
    }
    const defaultSlug = resolveWorkspace({ env: {}, homeConfig: cfgResult.value });
    let supervisorToken: string | undefined;
    if (defaultSlug.ok) {
      if (defaultSlug.value === slugResult.value) {
        supervisorToken = tokenResult.value;
      } else {
        const supervisorResult = await readSessionToken(homeDir, defaultSlug.value);
        if (!supervisorResult.ok) {
          if (
            supervisorResult.error.code === 'forbidden' ||
            supervisorResult.error.code === 'validation_failed'
          ) {
            return supervisorResult;
          }
          supervisorToken = undefined;
        } else {
          supervisorToken = supervisorResult.value;
        }
      }
    }
    return ok(
      createApiClient({
        baseUrl: baseResult.value,
        token: tokenResult.value,
        workspaceSlug: slugResult.value,
        ...(supervisorToken === undefined ? {} : { supervisorToken }),
        fetch: deps.fetch,
      }),
    );
  }

  async function resolvedServerBase(): Promise<Result<string, AppError>> {
    const cfgResult = await loadConfig(homeDir);
    if (!cfgResult.ok) {
      return cfgResult;
    }
    return resolveServerUrl({
      flag: globals.server,
      env: deps.env,
      config: cfgResult.value,
    });
  }

  function cachedClientFor(slug: WorkspaceSlug): Promise<Result<ApiClient>> {
    let client = cachedClients.get(slug);
    if (client === undefined) {
      client = buildClient(slug);
      cachedClients.set(slug, client);
    }
    return client;
  }

  async function resolvedWorkspace(): Promise<Result<WorkspaceSlug, AppError>> {
    const cfgResult = await context.config();
    if (!cfgResult.ok) {
      return cfgResult;
    }
    return resolveWorkspace({
      flag: globals.workspace,
      env: deps.env,
      homeConfig: cfgResult.value,
    });
  }

  const context: CliContext = {
    env: deps.env,
    homeDir,
    platform,
    async config(): Promise<Result<HomeConfigData>> {
      return loadConfig(homeDir);
    },
    get output(): CliOutput {
      return output;
    },
    async client(): Promise<Result<ApiClient>> {
      const slug = await resolvedWorkspace();
      if (!slug.ok) {
        return slug;
      }
      return cachedClientFor(slug.value);
    },
    clientFor(slug: WorkspaceSlug): Promise<Result<ApiClient>> {
      return cachedClientFor(slug);
    },
    exec: deps.exec,
    fetch: deps.fetch,
    now: deps.now,
    sleep,
    stdin: deps.stdin,
    resolvedServerBase,
    workspace: resolvedWorkspace,
    secretStore(slug: WorkspaceSlug): SecretStore {
      if (deps.secretStoreFor !== undefined) {
        return deps.secretStoreFor(slug);
      }
      return createWorkspaceSecretStore(slug, {
        platform,
        cwd: homeDir,
        readEnv: (key) => deps.env[key],
      });
    },
    configure(next: GlobalOptions): void {
      globals = { ...next };
      cachedClients.clear();
      rebuildOutput();
    },
  };
  return context;
}
