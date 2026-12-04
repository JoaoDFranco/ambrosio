// SPDX-License-Identifier: Apache-2.0
// The single harness port the run service holds: dispatches on the requested harness kind.

import type {
  HarnessAdapterPort,
  HarnessSpawnContext,
  HarnessTurnHandle,
} from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type {
  HarnessArtifactBundle,
  HarnessKind,
  HarnessMount,
  HarnessProbeResult,
  HarnessTurnRequest,
  RunStepSpec,
} from '@ambrosio/schemas';

const ROUTER_KIND_ORDER: readonly HarnessKind[] = [
  'cursor',
  'claude-code',
  'codex',
  'gemini',
  'opencode',
];

export class HarnessRouterAdapter implements HarnessAdapterPort {
  readonly #adapters: Readonly<Partial<Record<HarnessKind, HarnessAdapterPort>>>;

  constructor(adapters: Readonly<Partial<Record<HarnessKind, HarnessAdapterPort>>>) {
    this.#adapters = adapters;
  }

  #adapterFor(kind: HarnessKind): Result<HarnessAdapterPort> {
    const adapter = Object.hasOwn(this.#adapters, kind) ? this.#adapters[kind] : undefined;
    if (adapter === undefined) {
      return err(appError('validation_failed', 'No adapter is registered for this harness'));
    }
    return ok(adapter);
  }

  async probe(): Promise<Result<readonly HarnessProbeResult[]>> {
    const results: HarnessProbeResult[] = [];
    for (const kind of ROUTER_KIND_ORDER) {
      const adapter = this.#adapters[kind];
      if (adapter === undefined) {
        continue;
      }
      const probed = await adapter.probe();
      if (!probed.ok) {
        return probed;
      }
      results.push(...probed.value);
    }
    return ok(results);
  }

  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>> {
    const adapter = this.#adapterFor(input.from);
    return adapter.ok ? adapter.value.importArtifacts(input) : Promise.resolve(adapter);
  }

  mount(input: Parameters<HarnessAdapterPort['mount']>[0]): Promise<Result<HarnessMount>> {
    const adapter = this.#adapterFor(input.harness);
    return adapter.ok ? adapter.value.mount(input) : Promise.resolve(adapter);
  }

  startTurn(
    request: HarnessTurnRequest,
    spec: RunStepSpec,
    spawn: HarnessSpawnContext,
  ): Promise<Result<HarnessTurnHandle>> {
    const adapter = this.#adapterFor(request.harness);
    return adapter.ok ? adapter.value.startTurn(request, spec, spawn) : Promise.resolve(adapter);
  }
}
