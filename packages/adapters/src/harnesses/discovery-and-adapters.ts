// SPDX-License-Identifier: Apache-2.0
// Harness bindings, readiness probing and the generic CLI adapter for the non-Cursor harnesses.

import { access, constants } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  HarnessAdapterPort,
  HarnessSpawnContext,
  HarnessTurnHandle,
} from '@ambrosio/app-work';
import { ok, type Clock, type Result } from '@ambrosio/kernel';
import {
  HARNESS_DESCRIPTORS,
  type HarnessArtifactBundle,
  type HarnessKind,
  type HarnessMount,
  type HarnessProbeResult,
  type HarnessTurnRequest,
  type RunStepSpec,
} from '@ambrosio/schemas';

import type { SecretStore } from '../secrets/keychain.js';
import { spawnStreaming, type ProcessResult, type ProcessSpec } from '../system/process.js';

import { HarnessArtifactService } from './artifact-ir-compiler.js';
import {
  startCliTurn,
  type HarnessAdapterDeps,
  type HarnessCliBinding,
  type HookLayer,
  type SpawnStreamingFn,
} from './cli-turn.js';
import { CURSOR_HARNESS_BINDING, CursorHarnessAdapter } from './cursor/cli-runner.js';
import { parseStreamJsonLine } from './cursor/stream-json.js';
import { HarnessRouterAdapter } from './router.js';

export const HARNESS_KINDS = ['cursor', 'claude-code', 'codex', 'gemini', 'opencode'] as const;

const GENERIC_NOT_LOGGED_IN =
  /not (?:logged|signed) in|log ?in required|invalid api key|unauthori[sz]ed/i;
const GENERIC_QUOTA = /quota|usage limit|rate limit|out of credits|insufficient credit/i;

/**
 * CLI bindings per harness. The cursor entry is native; every other entry runs on the PATH
 * shims alone until a pre-tool hook interface is shown to work.
 */
export const HARNESS_CLI_BINDINGS: Readonly<Record<HarnessKind, HarnessCliBinding>> = {
  cursor: CURSOR_HARNESS_BINDING,
  // SPIKE(POC-11): claude-code flags, stream format, authEnvName and pre-tool hook interface are unverified
  'claude-code': {
    binary: 'claude',
    versionArgs: ['--version'],
    authEnvName: 'ANTHROPIC_API_KEY',
    credentialKey: 'harness.claudecode.credential',
    hookLayer: 'shims_only',
    mountEnvName: 'CLAUDE_CONFIG_DIR',
    notLoggedInPattern: GENERIC_NOT_LOGGED_IN,
    quotaPattern: GENERIC_QUOTA,
    runArgs: (spec: RunStepSpec): readonly string[] => [
      '-p',
      spec.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      spec.model.id,
    ],
    parseLine: parseStreamJsonLine,
  },
  // SPIKE(POC-11): codex flags, stream format, authEnvName and pre-tool hook interface are unverified
  codex: {
    binary: 'codex',
    versionArgs: ['--version'],
    authEnvName: 'OPENAI_API_KEY',
    credentialKey: 'harness.codex.credential',
    hookLayer: 'shims_only',
    mountEnvName: 'CODEX_HOME',
    notLoggedInPattern: GENERIC_NOT_LOGGED_IN,
    quotaPattern: GENERIC_QUOTA,
    runArgs: (spec: RunStepSpec): readonly string[] => [
      'exec',
      '--json',
      '--model',
      spec.model.id,
      spec.prompt,
    ],
    parseLine: parseStreamJsonLine,
  },
  // SPIKE(POC-11): gemini flags, stream format, authEnvName and pre-tool hook interface are unverified
  gemini: {
    binary: 'gemini',
    versionArgs: ['--version'],
    authEnvName: 'GEMINI_API_KEY',
    credentialKey: 'harness.gemini.credential',
    hookLayer: 'shims_only',
    mountEnvName: 'GEMINI_CLI_HOME',
    notLoggedInPattern: GENERIC_NOT_LOGGED_IN,
    quotaPattern: GENERIC_QUOTA,
    runArgs: (spec: RunStepSpec): readonly string[] => [
      '-p',
      spec.prompt,
      '--output-format',
      'stream-json',
      '--model',
      spec.model.id,
    ],
    parseLine: parseStreamJsonLine,
  },
  // SPIKE(POC-11): opencode flags, stream format, authEnvName and pre-tool hook interface are unverified
  opencode: {
    binary: 'opencode',
    versionArgs: ['--version'],
    authEnvName: 'OPENCODE_API_KEY',
    credentialKey: 'harness.opencode.credential',
    hookLayer: 'shims_only',
    mountEnvName: 'OPENCODE_CONFIG_DIR',
    notLoggedInPattern: GENERIC_NOT_LOGGED_IN,
    quotaPattern: GENERIC_QUOTA,
    runArgs: (spec: RunStepSpec): readonly string[] => [
      'run',
      '--format',
      'json',
      '--model',
      spec.model.id,
      spec.prompt,
    ],
    parseLine: parseStreamJsonLine,
  },
};

export type HarnessProbeReport = HarnessProbeResult & { readonly hookLayer: HookLayer };

export type HarnessProbeOptions = {
  readonly runProcess: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  readonly which: (binary: string) => Promise<string | null>;
  readonly secrets: SecretStore;
  readonly clock: Clock;
  readonly bindings?: Readonly<Record<HarnessKind, HarnessCliBinding>>;
};

export type HarnessProbe = {
  probeKind(kind: HarnessKind): Promise<HarnessProbeResult>;
  probeDetailed(kind: HarnessKind): Promise<HarnessProbeReport>;
  probe(): Promise<Result<readonly HarnessProbeResult[]>>;
};

/** Default chosen: ten seconds for one version query. */
export const PROBE_TIMEOUT_MS = 10_000 as const;

function parseVersion(text: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];
}

function atLeast(version: string, minimum: string): boolean {
  const left = version.split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) {
      return a > b;
    }
  }
  return true;
}

/** Finds an executable on `PATH` without running it. */
export async function whichBinary(binary: string): Promise<string | null> {
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (dir === '') {
      continue;
    }
    const candidate = path.join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Builds the readiness probe. Authentication readiness is an existence check on the workspace
 * secret store: no credential value is read and no CLI is run to ask about login.
 */
export function createHarnessProbe(options: HarnessProbeOptions): HarnessProbe {
  const bindings = options.bindings ?? HARNESS_CLI_BINDINGS;
  const probeDetailed = async (kind: HarnessKind): Promise<HarnessProbeReport> => {
    const binding = bindings[kind];
    const checkedAt = options.clock.now().toISOString();
    const located = await options.which(binding.binary);
    let version: string | undefined;
    if (located !== null) {
      const ran = await options.runProcess({
        command: located,
        args: binding.versionArgs,
        cwd: os.tmpdir(),
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (ran.ok) {
        version = parseVersion(ran.value.stdout);
      }
    }
    let authReady = false;
    if (binding.authEnvName !== null && binding.credentialKey !== null) {
      const present = await options.secrets.has(binding.credentialKey);
      authReady = present.ok && present.value;
    }
    return {
      kind,
      binaryFound: located !== null,
      ...(version === undefined ? {} : { version }),
      versionCompatible:
        version !== undefined && atLeast(version, HARNESS_DESCRIPTORS[kind].minVersion),
      authReady,
      checkedAt,
      hookLayer: binding.hookLayer,
    };
  };
  const probeKind = async (kind: HarnessKind): Promise<HarnessProbeResult> => {
    const report = await probeDetailed(kind);
    return {
      kind: report.kind,
      binaryFound: report.binaryFound,
      ...(report.version === undefined ? {} : { version: report.version }),
      versionCompatible: report.versionCompatible,
      authReady: report.authReady,
      checkedAt: report.checkedAt,
    };
  };
  return {
    probeKind,
    probeDetailed,
    probe: async (): Promise<Result<readonly HarnessProbeResult[]>> => {
      const results: HarnessProbeResult[] = [];
      for (const kind of HARNESS_KINDS) {
        results.push(await probeKind(kind));
      }
      return ok(results);
    },
  };
}

export type CliHarnessAdapterDeps = Omit<HarnessAdapterDeps, 'binding'>;

/** Adapter for any CLI harness described by a binding; shares the turn engine with Cursor. */
export class CliHarnessAdapter implements HarnessAdapterPort {
  readonly kind: HarnessKind;
  readonly #deps: HarnessAdapterDeps;

  constructor(deps: HarnessAdapterDeps) {
    this.kind = deps.kind;
    this.#deps = deps;
  }

  async probe(): Promise<Result<readonly HarnessProbeResult[]>> {
    return ok([await this.#deps.probeKind(this.kind)]);
  }

  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>> {
    return this.#deps.artifacts.importArtifacts(input);
  }

  mount(input: Parameters<HarnessAdapterPort['mount']>[0]): Promise<Result<HarnessMount>> {
    return this.#deps.artifacts.mount(input);
  }

  startTurn(
    request: HarnessTurnRequest,
    spec: RunStepSpec,
    spawn: HarnessSpawnContext,
  ): Promise<Result<HarnessTurnHandle>> {
    return startCliTurn(this.#deps, request, spec, spawn);
  }
}

export type HarnessAdaptersOptions = {
  readonly probe: HarnessProbe;
  readonly clock: Clock;
  readonly nextTurnId: () => string;
  readonly spawn?: SpawnStreamingFn;
  readonly artifacts?: Pick<HarnessAdapterPort, 'importArtifacts' | 'mount'>;
  readonly bindings?: Readonly<Record<HarnessKind, HarnessCliBinding>>;
};

/** Builds the single port the run service holds: one adapter per kind behind a router. */
export function createHarnessRouter(options: HarnessAdaptersOptions): HarnessRouterAdapter {
  const bindings = options.bindings ?? HARNESS_CLI_BINDINGS;
  const shared = {
    spawn: options.spawn ?? spawnStreaming,
    clock: options.clock,
    nextTurnId: options.nextTurnId,
    probeKind: (kind: HarnessKind): Promise<HarnessProbeResult> => options.probe.probeKind(kind),
    artifacts: options.artifacts ?? new HarnessArtifactService(),
  };
  const adapters: Record<HarnessKind, HarnessAdapterPort> = {
    cursor: new CursorHarnessAdapter(shared),
    'claude-code': new CliHarnessAdapter({
      ...shared,
      kind: 'claude-code',
      binding: bindings['claude-code'],
    }),
    codex: new CliHarnessAdapter({ ...shared, kind: 'codex', binding: bindings.codex }),
    gemini: new CliHarnessAdapter({ ...shared, kind: 'gemini', binding: bindings.gemini }),
    opencode: new CliHarnessAdapter({ ...shared, kind: 'opencode', binding: bindings.opencode }),
  };
  return new HarnessRouterAdapter(adapters);
}
