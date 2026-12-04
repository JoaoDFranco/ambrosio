// SPDX-License-Identifier: Apache-2.0
// System One decision adapter: raw probabilities from a loopback scoring server or an in-process
// ONNX model. Calibration, the `None` credit and claim closing stay in the evaluation engine.

import type { JevOption, JevQuestion, SystemOneDecisionPort } from '@ambrosio/app-eval';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { HardwareTier } from '@ambrosio/schemas';

import type {
  LocalRuntimeMonitor,
  LoopbackGuard,
  LoopbackTransport,
} from './loopback-and-runtime-monitor.js';

/** Forty probes must finish within ninety seconds. */
export const OPENJEV_PROBE_BUDGET_MS = 90_000;

export const OPENJEV_LOCAL_MODES = ['local_openjev', 'system_one'] as const;
export type OpenJevLocalMode = (typeof OPENJEV_LOCAL_MODES)[number];

/** The in-process model surface the adapter needs; `onnxruntime-node` provides it. */
export type OnnxScorer = {
  /** Returns one raw score per output slot for the prompt; the adapter normalises them. */
  run(prompt: string, outputSlots: number): Promise<readonly number[]>;
};

type OnnxTensorModule = {
  readonly InferenceSession: {
    create(modelPath: string): Promise<{
      readonly outputNames: readonly string[];
      run(
        feeds: Record<string, unknown>,
      ): Promise<Record<string, { readonly data: ArrayLike<number | bigint> }>>;
    }>;
  };
  readonly Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => unknown;
};

export type OpenJevAdapterDeps = {
  readonly clock: Clock;
  readonly guard: LoopbackGuard;
  readonly monitor: LocalRuntimeMonitor;
  readonly transport: LoopbackTransport;
  readonly hardwareTier: HardwareTier;
  /** The `jev.mode` value; anything other than the two local modes is refused. */
  readonly mode: string;
  /** Runtime named by the profile; only `onnx-jev` is served. */
  readonly profileRuntime: string;
  /** Loopback scoring server for `local_openjev`. */
  readonly serverLocator?: string;
  /** In-process backend for `system_one`; built lazily from `onnxruntime-node` when absent. */
  readonly onnx?: OnnxScorer;
  readonly signal?: AbortSignal;
};

export type JevProbeRequest =
  | { readonly kind: 'noul'; readonly question: JevQuestion }
  | { readonly kind: 'score'; readonly question: JevQuestion; readonly levels: readonly string[] }
  | {
      readonly kind: 'choice';
      readonly question: JevQuestion;
      readonly options: readonly JevOption[];
    };

export type JevProbeResult =
  | { readonly kind: 'noul'; readonly pYes: number }
  | { readonly kind: 'score' | 'choice'; readonly probabilities: readonly number[] };

export type JevBatchOutcome = {
  readonly results: readonly JevProbeResult[];
  readonly elapsedMs: number;
  readonly withinBudget: boolean;
};

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function mismatch(message: string): Result<never> {
  return err(appError('schema_mismatch', message));
}

function softmax(values: readonly number[]): readonly number[] {
  const max = Math.max(...values);
  const exps = values.map((v) => Math.exp(v - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / total);
}

/** Loads `onnxruntime-node` on first use; the package is optional and absent on some machines. */
export function createOnnxScorer(
  modelPath: string,
  tokenize: (text: string) => readonly number[],
): OnnxScorer {
  let loaded:
    | Promise<{
        module: OnnxTensorModule;
        session: Awaited<ReturnType<OnnxTensorModule['InferenceSession']['create']>>;
      }>
    | undefined;
  const load = (): NonNullable<typeof loaded> => {
    const specifier = 'onnxruntime-node';
    loaded ??= (import(specifier) as Promise<OnnxTensorModule>).then(async (module) => ({
      module,
      session: await module.InferenceSession.create(modelPath),
    }));
    return loaded;
  };
  return {
    async run(prompt: string, outputSlots: number): Promise<readonly number[]> {
      const { module, session } = await load();
      const ids = BigInt64Array.from(tokenize(prompt).map((id) => BigInt(id)));
      // SPIKE(POC-62): input names (input_ids, attention_mask) and the logits output binding are unverified
      const feeds = {
        input_ids: new module.Tensor('int64', ids, [1, ids.length]),
        attention_mask: new module.Tensor('int64', new BigInt64Array(ids.length).fill(1n), [
          1,
          ids.length,
        ]),
      };
      const outputs = await session.run(feeds);
      const name = session.outputNames[0];
      const logits = name === undefined ? undefined : outputs[name];
      if (logits === undefined || logits.data.length < outputSlots) {
        return [];
      }
      return Array.from(logits.data, Number).slice(logits.data.length - outputSlots);
    },
  };
}

export class OpenJevAdapter implements SystemOneDecisionPort {
  private readonly deps: OpenJevAdapterDeps;

  constructor(deps: OpenJevAdapterDeps) {
    this.deps = deps;
  }

  noul(q: JevQuestion): Promise<Result<{ pYes: number }>> {
    return this.probeNoul(q);
  }

  async score(
    q: JevQuestion,
    levels: readonly string[],
  ): Promise<Result<{ probabilities: readonly number[] }>> {
    const result = await this.run({ kind: 'score', question: q, levels });
    return this.asDistribution(result);
  }

  async choice(
    q: JevQuestion,
    options: readonly JevOption[],
  ): Promise<Result<{ probabilities: readonly number[] }>> {
    const result = await this.run({ kind: 'choice', question: q, options });
    return this.asDistribution(result);
  }

  /** Sequential probes, each bounded by the monitor slots; `elapsedMs` feeds the probe budget. */
  async scoreBatch(requests: readonly JevProbeRequest[]): Promise<Result<JevBatchOutcome>> {
    const startedMs = this.deps.clock.now().getTime();
    const results: JevProbeResult[] = [];
    for (const request of requests) {
      const result = await this.run(request);
      if (!result.ok) {
        return result;
      }
      results.push(result.value);
    }
    const elapsedMs = Math.max(0, this.deps.clock.now().getTime() - startedMs);
    return ok({ results, elapsedMs, withinBudget: elapsedMs <= OPENJEV_PROBE_BUDGET_MS });
  }

  private async probeNoul(q: JevQuestion): Promise<Result<{ pYes: number }>> {
    const result = await this.run({ kind: 'noul', question: q });
    if (!result.ok) {
      return result;
    }
    return result.value.kind === 'noul'
      ? ok({ pYes: result.value.pYes })
      : mismatch('Scoring backend returned a distribution for a yes/no probe');
  }

  private asDistribution(
    result: Result<JevProbeResult>,
  ): Result<{ probabilities: readonly number[] }> {
    if (!result.ok) {
      return result;
    }
    return result.value.kind === 'noul'
      ? mismatch('Scoring backend returned a yes/no probability for a distribution probe')
      : ok({ probabilities: result.value.probabilities });
  }

  private async run(request: JevProbeRequest): Promise<Result<JevProbeResult>> {
    const mode = OPENJEV_LOCAL_MODES.find((candidate) => candidate === this.deps.mode);
    if (mode === undefined || this.deps.profileRuntime !== 'onnx-jev') {
      return err(
        appError('forbidden', 'The decision adapter serves only the local jev modes', {
          reason: 'runtime_not_local',
        }),
      );
    }
    const lease = await this.deps.monitor.admit({
      tier: 'L1',
      lane: 'gate',
      hardwareTier: this.deps.hardwareTier,
      signal: this.deps.signal ?? new AbortController().signal,
    });
    if (!lease.ok) {
      return lease;
    }
    try {
      return mode === 'local_openjev' ? await this.viaServer(request) : await this.viaOnnx(request);
    } finally {
      lease.value.release();
    }
  }

  private slots(request: JevProbeRequest): number {
    switch (request.kind) {
      case 'noul':
        return 2;
      case 'score':
        return request.levels.length;
      case 'choice':
        return request.options.length;
      default: {
        const exhaustive: never = request;
        return exhaustive;
      }
    }
  }

  private shape(request: JevProbeRequest, values: readonly number[]): Result<JevProbeResult> {
    if (request.kind === 'noul') {
      const pYes = values[0];
      return values.length === 1 && isProbability(pYes)
        ? ok({ kind: 'noul', pYes })
        : mismatch('Scoring backend returned an invalid yes/no probability');
    }
    if (values.length !== this.slots(request) || !values.every(isProbability)) {
      return mismatch('Scoring backend returned a malformed distribution');
    }
    return ok({ kind: request.kind, probabilities: values });
  }

  private async viaServer(request: JevProbeRequest): Promise<Result<JevProbeResult>> {
    const locator = this.deps.serverLocator;
    if (locator === undefined) {
      return err(appError('precondition_failed', 'No scoring server is configured'));
    }
    const location = await this.deps.guard.check(locator, {
      classification: 'confidential',
      storageScope: 'brain',
    });
    if (!location.ok) {
      return location;
    }
    const response = await this.deps.transport(location.value.endpoint, {
      method: 'POST',
      path: `${location.value.basePath}/score`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        request.kind === 'noul'
          ? { kind: 'noul', prompt: request.question.prompt }
          : request.kind === 'score'
            ? { kind: 'score', prompt: request.question.prompt, levels: request.levels }
            : {
                kind: 'choice',
                prompt: request.question.prompt,
                options: request.options.map((o) => o.label),
              },
      ),
    });
    if (!response.ok) {
      return response;
    }
    let json: unknown;
    try {
      json = JSON.parse(response.value.body);
    } catch {
      return mismatch('Scoring server returned a body that is not JSON');
    }
    if (json === null || typeof json !== 'object') {
      return mismatch('Scoring server returned an unexpected body');
    }
    const record = json as { pYes?: unknown; probabilities?: unknown };
    if (request.kind === 'noul') {
      return this.shape(request, [record.pYes as number]);
    }
    return Array.isArray(record.probabilities)
      ? this.shape(request, record.probabilities as number[])
      : mismatch('Scoring server returned no probabilities');
  }

  private async viaOnnx(request: JevProbeRequest): Promise<Result<JevProbeResult>> {
    const scorer = this.deps.onnx;
    if (scorer === undefined) {
      return err(appError('unavailable', 'The in-process scoring model is not loaded'));
    }
    const slots = this.slots(request);
    let raw: readonly number[];
    try {
      raw = await scorer.run(request.question.prompt, slots);
    } catch {
      return err(appError('unavailable', 'The in-process scoring model failed to run'));
    }
    if (raw.length !== slots || !raw.every((v) => Number.isFinite(v))) {
      return mismatch('The in-process scoring model returned an unexpected output size');
    }
    const probabilities = softmax(raw);
    return request.kind === 'noul'
      ? this.shape(request, [probabilities[1] ?? Number.NaN])
      : this.shape(request, probabilities);
  }
}
