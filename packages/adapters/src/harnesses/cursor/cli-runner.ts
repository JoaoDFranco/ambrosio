// SPDX-License-Identifier: Apache-2.0
// Cursor agent CLI adapter: runs one harness turn per child process and streams run events.

import type {
  HarnessAdapterPort,
  HarnessSpawnContext,
  HarnessTurnHandle,
} from '@ambrosio/app-work';
import { ok, type Result } from '@ambrosio/kernel';
import type {
  HarnessArtifactBundle,
  HarnessKind,
  HarnessMount,
  HarnessProbeResult,
  HarnessTurnRequest,
  RunStepSpec,
} from '@ambrosio/schemas';

import { startCliTurn, type HarnessAdapterDeps, type HarnessCliBinding } from '../cli-turn.js';

import { parseStreamJsonLine } from './stream-json.js';

// SPIKE(POC-11): resume flag, config-mount variable, mode flag and login and quota stderr patterns are unverified
export const CURSOR_CLI_BINDINGS = {
  binary: 'cursor-agent',
  versionArgs: ['--version'],
  authEnvName: 'CURSOR_API_KEY',
  credentialKey: 'harness.cursor.credential',
  mountEnvName: 'CURSOR_CONFIG_DIR',
  resumeFlag: '--resume',
  modeFlag: '--mode',
  notLoggedInPattern: /not (?:logged|signed) in|log ?in required|authentication required/i,
  quotaPattern: /quota|usage limit|rate limit exceeded|out of credits/i,
  askModesReadOnly: false,
} as const;

/** Exact argument vector for a harness step; the model is always passed explicitly. */
export function buildAgentArgs(spec: RunStepSpec): readonly string[] {
  return ['-p', spec.prompt, '--output-format', 'stream-json', '--model', spec.model.id];
}

export const CURSOR_HARNESS_BINDING: HarnessCliBinding = {
  binary: CURSOR_CLI_BINDINGS.binary,
  versionArgs: CURSOR_CLI_BINDINGS.versionArgs,
  authEnvName: CURSOR_CLI_BINDINGS.authEnvName,
  credentialKey: CURSOR_CLI_BINDINGS.credentialKey,
  hookLayer: 'native',
  mountEnvName: CURSOR_CLI_BINDINGS.mountEnvName,
  notLoggedInPattern: CURSOR_CLI_BINDINGS.notLoggedInPattern,
  quotaPattern: CURSOR_CLI_BINDINGS.quotaPattern,
  runArgs: buildAgentArgs,
  parseLine: parseStreamJsonLine,
};

export type CursorHarnessAdapterDeps = Omit<HarnessAdapterDeps, 'kind' | 'binding'>;

export class CursorHarnessAdapter implements HarnessAdapterPort {
  readonly kind = 'cursor' as const;
  readonly #deps: HarnessAdapterDeps;

  constructor(deps: CursorHarnessAdapterDeps) {
    this.#deps = { ...deps, kind: 'cursor', binding: CURSOR_HARNESS_BINDING };
  }

  async probe(): Promise<Result<readonly HarnessProbeResult[]>> {
    return ok([await this.#deps.probeKind('cursor')]);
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
