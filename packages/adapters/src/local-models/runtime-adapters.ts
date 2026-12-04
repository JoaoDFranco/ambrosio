// SPDX-License-Identifier: Apache-2.0
// Runtime adapters for the local inference engines. Every call passes the loopback guard and the
// admission monitor before a byte is sent; no adapter falls back to another provider.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

import type {
  LocalGenerateRequest,
  LocalGenerateResult,
  LocalModelProviderPort,
} from '@ambrosio/app-platform';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { LocalModelProfile, LocalRuntime } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { isInside, resolveInside } from '../fs/safe-path.js';

import { matchesJsonSchema } from './json-schema-check.js';
import {
  type AdmissionLane,
  type LocalRuntimeMonitor,
  type LoopbackGuard,
  type LoopbackLocation,
  type LoopbackTransport,
} from './loopback-and-runtime-monitor.js';

function mapSidecarUnavailable<T>(
  storageScope: LocalGenerateRequest['storageScope'],
  result: Result<T>,
): Result<T> {
  if (result.ok || storageScope !== 'external_sidecar') {
    return result;
  }
  if (result.error.code === 'unavailable') {
    return err(
      appError('unavailable', 'Local runtime unavailable for an air-gapped sidecar', {
        reason: 'local_runtime_unavailable_for_airgapped_sidecar',
      }),
    );
  }
  return result;
}

export type FileDigest = {
  mtimeMs(absolutePath: string): Promise<Result<number>>;
  sha256Hex(absolutePath: string): Promise<Result<string>>;
};

export function createNodeFileDigest(): FileDigest {
  return {
    async mtimeMs(absolutePath: string): Promise<Result<number>> {
      try {
        return ok((await stat(absolutePath)).mtimeMs);
      } catch {
        return err(appError('not_found', 'Model weights file was not found'));
      }
    },
    sha256Hex(absolutePath: string): Promise<Result<string>> {
      return new Promise((resolve) => {
        const hash = createHash('sha256');
        const stream = createReadStream(absolutePath);
        stream.on('data', (chunk) => {
          hash.update(chunk);
        });
        stream.on('error', () => {
          resolve(err(appError('not_found', 'Model weights file could not be read')));
        });
        stream.on('end', () => {
          resolve(ok(hash.digest('hex')));
        });
      });
    },
  };
}

export type LocalRuntimeAdapterDeps = {
  /** Literal loopback base URL or `unix://` locator of the running engine. */
  readonly runtimeLocator: string;
  readonly guard: LoopbackGuard;
  readonly monitor: LocalRuntimeMonitor;
  readonly transport: LoopbackTransport;
  readonly clock: Clock;
  /** The single licence rule; a refusal stops the call before any byte is sent. */
  readonly checkLicense: (license: string) => Result<void>;
  readonly signal?: AbortSignal;
  /** Defaults: L1 runs interactive, L2 runs as background work. */
  readonly laneFor?: (profile: LocalModelProfile) => AdmissionLane;
  /** Ollama only: how long the engine keeps the model loaded after a call. */
  readonly keepAlive?: string;
  /** llama-cpp only: directory that holds the GGUF files named by profile locators. */
  readonly modelsRoot?: string;
  readonly fileDigest?: FileDigest;
  /** mlx-lm only: optional adapter path, which must sit inside the workspace root. */
  readonly loraAdapterPath?: string;
  readonly workspaceRoot?: string;
};

const OllamaChatResponse = Type.Object({
  message: Type.Object({ content: Type.String() }),
});
const OllamaTagsResponse = Type.Object({
  models: Type.Array(Type.Object({ name: Type.String() })),
});
const OpenAiChatResponse = Type.Object({
  choices: Type.Array(Type.Object({ message: Type.Object({ content: Type.String() }) }), {
    minItems: 1,
  }),
});
const LlamaCompletionResponse = Type.Object({ content: Type.String() });

function schemaMismatch(message: string): Result<never> {
  return err(appError('schema_mismatch', message));
}

function parseJsonBody(text: string): Result<unknown> {
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return schemaMismatch('Local runtime returned a body that is not JSON');
  }
}

abstract class GuardedRuntimeAdapter implements LocalModelProviderPort {
  abstract readonly runtime: LocalRuntime;

  protected readonly deps: LocalRuntimeAdapterDeps;

  constructor(deps: LocalRuntimeAdapterDeps) {
    this.deps = deps;
  }

  protected abstract prepare(profile: LocalModelProfile): Promise<Result<void>>;
  protected abstract healthRequest(): { readonly path: string };
  protected abstract parseHealth(
    profile: LocalModelProfile,
    body: unknown,
  ): { reachable: boolean; loaded: boolean };
  protected abstract buildGenerate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): { readonly path: string; readonly body: unknown };
  protected abstract extractContent(body: unknown): Result<string>;
  abstract unload(profile: LocalModelProfile): Promise<Result<void>>;

  protected async locate(
    classification: LocalGenerateRequest['classification'],
    storageScope: LocalGenerateRequest['storageScope'],
  ): Promise<Result<LoopbackLocation>> {
    return this.deps.guard.check(this.deps.runtimeLocator, { classification, storageScope });
  }

  protected async send(
    location: LoopbackLocation,
    storageScope: LocalGenerateRequest['storageScope'],
    req: { method: 'GET' | 'POST'; path: string; body?: unknown },
  ): Promise<Result<string>> {
    const response = await this.deps.transport(location.endpoint, {
      method: req.method,
      path: `${location.basePath}${req.path}`,
      ...(req.body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(req.body),
          }),
    });
    if (response.ok) {
      return ok(response.value.body);
    }
    return mapSidecarUnavailable(storageScope, response);
  }

  async health(
    profile: LocalModelProfile,
  ): Promise<Result<{ reachable: boolean; loaded: boolean }>> {
    const location = await this.locate('internal', 'brain');
    if (!location.ok) {
      return location;
    }
    const response = await this.send(location.value, 'brain', {
      method: 'GET',
      ...this.healthRequest(),
    });
    if (!response.ok) {
      if (response.error.code === 'unavailable') {
        return ok({ reachable: false, loaded: false });
      }
      return response;
    }
    const body = parseJsonBody(response.value);
    return ok(this.parseHealth(profile, body.ok ? body.value : undefined));
  }

  async generate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): Promise<Result<LocalGenerateResult>> {
    const licence = this.deps.checkLicense(profile.license);
    if (!licence.ok) {
      return err(
        appError('forbidden', 'Model licence is not on the allowlist', {
          reason: 'licence_not_allowed',
        }),
      );
    }
    const location = await this.locate(request.classification, request.storageScope);
    if (!location.ok) {
      return mapSidecarUnavailable(request.storageScope, location);
    }
    const prepared = await this.prepare(profile);
    if (!prepared.ok) {
      return prepared;
    }
    const lane =
      this.deps.laneFor?.(profile) ??
      (profile.assignedTier === 'L1' ? 'interactive' : 'background');
    const lease = await this.deps.monitor.admit({
      tier: profile.assignedTier,
      lane,
      hardwareTier: profile.hardwareTier,
      signal: this.deps.signal ?? new AbortController().signal,
    });
    if (!lease.ok) {
      return mapSidecarUnavailable(request.storageScope, lease);
    }
    try {
      const startedMs = this.deps.clock.now().getTime();
      const built = this.buildGenerate(profile, request);
      const response = await this.send(location.value, request.storageScope, {
        method: 'POST',
        path: built.path,
        body: built.body,
      });
      this.deps.monitor.markUsed(this.runtime, profile.modelId);
      if (!response.ok) {
        return response;
      }
      const body = parseJsonBody(response.value);
      if (!body.ok) {
        return body;
      }
      const content = this.extractContent(body.value);
      if (!content.ok) {
        return content;
      }
      const structured = this.validateStructured(content.value, request);
      if (!structured.ok) {
        return structured;
      }
      const latencyMs = Math.max(0, this.deps.clock.now().getTime() - startedMs);
      return ok({
        content: content.value,
        ...(structured.value === undefined ? {} : { parsed: structured.value }),
        latencyMs,
        peakRamBytes: null,
      });
    } finally {
      lease.value.release();
    }
  }

  protected validateStructured(content: string, request: LocalGenerateRequest): Result<unknown> {
    if (request.jsonSchema === undefined) {
      return ok(undefined);
    }
    const parsed = parseJsonBody(content);
    if (!parsed.ok) {
      return schemaMismatch('Model output is not valid JSON');
    }
    if (!matchesJsonSchema(request.jsonSchema, parsed.value)) {
      return schemaMismatch('Model output does not match the requested schema');
    }
    return parsed;
  }

  protected checkBody<S extends Parameters<typeof Value.Check>[0]>(
    schema: S,
    body: unknown,
  ): boolean {
    return Value.Check(schema, body);
  }
}

class OllamaAdapter extends GuardedRuntimeAdapter {
  readonly runtime = 'ollama' as const;

  protected prepare(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  protected healthRequest(): { readonly path: string } {
    return { path: '/api/tags' };
  }

  protected parseHealth(
    profile: LocalModelProfile,
    body: unknown,
  ): { reachable: boolean; loaded: boolean } {
    if (!this.checkBody(OllamaTagsResponse, body)) {
      return { reachable: true, loaded: false };
    }
    const tags = body as { models: { name: string }[] };
    return { reachable: true, loaded: tags.models.some((m) => m.name === profile.modelId) };
  }

  protected buildGenerate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): { readonly path: string; readonly body: unknown } {
    return {
      path: '/api/chat',
      body: {
        model: profile.modelId,
        messages: request.messages,
        stream: false,
        ...(request.jsonSchema === undefined ? {} : { format: request.jsonSchema }),
        keep_alive: this.deps.keepAlive ?? '10m',
        options: { temperature: request.temperature, num_predict: request.maxTokens },
      },
    };
  }

  protected extractContent(body: unknown): Result<string> {
    if (!this.checkBody(OllamaChatResponse, body)) {
      return schemaMismatch('Ollama response has an unexpected shape');
    }
    return ok((body as { message: { content: string } }).message.content);
  }

  async unload(profile: LocalModelProfile): Promise<Result<void>> {
    const location = await this.locate('internal', 'brain');
    if (!location.ok) {
      return location;
    }
    const response = await this.send(location.value, 'brain', {
      method: 'POST',
      path: '/api/generate',
      body: { model: profile.modelId, keep_alive: 0 },
    });
    return response.ok ? ok(undefined) : response;
  }
}

abstract class OpenAiShapedAdapter extends GuardedRuntimeAdapter {
  protected healthRequest(): { readonly path: string } {
    return { path: '/v1/models' };
  }

  protected parseHealth(): { reachable: boolean; loaded: boolean } {
    return { reachable: true, loaded: true };
  }

  protected extractContent(body: unknown): Result<string> {
    if (!this.checkBody(OpenAiChatResponse, body)) {
      return schemaMismatch('Chat completion response has an unexpected shape');
    }
    const first = (body as { choices: { message: { content: string } }[] }).choices[0];
    return first === undefined
      ? schemaMismatch('Chat completion response has no choices')
      : ok(first.message.content);
  }

  unload(): Promise<Result<void>> {
    return Promise.resolve(
      err(appError('unsupported', 'This runtime cannot unload a model on request')),
    );
  }
}

class MlxLmAdapter extends OpenAiShapedAdapter {
  readonly runtime = 'mlx-lm' as const;

  protected prepare(): Promise<Result<void>> {
    const adapterPath = this.deps.loraAdapterPath;
    if (adapterPath === undefined) {
      return Promise.resolve(ok(undefined));
    }
    const root = this.deps.workspaceRoot;
    if (root === undefined || !isInside(root, adapterPath)) {
      return Promise.resolve(
        err(
          appError('forbidden', 'LoRA adapter path must sit inside the workspace root', {
            reason: 'adapter_outside_workspace',
          }),
        ),
      );
    }
    return Promise.resolve(ok(undefined));
  }

  protected buildGenerate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): { readonly path: string; readonly body: unknown } {
    return {
      path: '/v1/chat/completions',
      body: {
        model: profile.modelId,
        messages: request.messages,
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        ...(this.deps.loraAdapterPath === undefined ? {} : { adapters: this.deps.loraAdapterPath }),
      },
    };
  }
}

export type VllmBatchItem = {
  readonly profile: LocalModelProfile;
  readonly request: LocalGenerateRequest;
};

export class VllmAdapter extends OpenAiShapedAdapter {
  readonly runtime = 'vllm' as const;

  protected prepare(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  protected buildGenerate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): { readonly path: string; readonly body: unknown } {
    return {
      path: '/v1/chat/completions',
      body: {
        model: profile.modelId,
        messages: request.messages,
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        ...(request.jsonSchema === undefined
          ? {}
          : {
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: 'local_model_output',
                  schema: request.jsonSchema,
                  strict: true,
                },
              },
            }),
      },
    };
  }

  /** Sequential requests; each one holds a slot of the shared monitor while it runs. */
  async generateBatch(
    items: readonly VllmBatchItem[],
  ): Promise<Result<readonly LocalGenerateResult[]>> {
    const results: LocalGenerateResult[] = [];
    for (const item of items) {
      const result = await this.generate(item.profile, item.request);
      if (!result.ok) {
        return result;
      }
      results.push(result.value);
    }
    return ok(results);
  }
}

class LlamaCppAdapter extends GuardedRuntimeAdapter {
  readonly runtime = 'llama-cpp' as const;
  readonly #verified = new Map<string, number>();

  protected async prepare(profile: LocalModelProfile): Promise<Result<void>> {
    const root = this.deps.modelsRoot;
    const digest = this.deps.fileDigest;
    if (root === undefined || digest === undefined) {
      return err(
        appError('precondition_failed', 'GGUF verification needs a models directory', {
          reason: 'weights_root_missing',
        }),
      );
    }
    const resolved = await resolveInside(root, profile.locator);
    if (!resolved.ok) {
      return resolved;
    }
    const mtime = await digest.mtimeMs(resolved.value);
    if (!mtime.ok) {
      return mtime;
    }
    const cacheKey = `${resolved.value}\u0000${profile.weightsSha256}`;
    if (this.#verified.get(cacheKey) === mtime.value) {
      return ok(undefined);
    }
    const sha = await digest.sha256Hex(resolved.value);
    if (!sha.ok) {
      return sha;
    }
    if (`sha256:${sha.value}` !== profile.weightsSha256) {
      return err(
        appError('forbidden', 'Model weights do not match the pinned hash', {
          reason: 'weights_hash_mismatch',
        }),
      );
    }
    this.#verified.set(cacheKey, mtime.value);
    return ok(undefined);
  }

  protected healthRequest(): { readonly path: string } {
    return { path: '/health' };
  }

  protected parseHealth(): { reachable: boolean; loaded: boolean } {
    return { reachable: true, loaded: true };
  }

  protected buildGenerate(
    _profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): { readonly path: string; readonly body: unknown } {
    const prompt = `${request.messages.map((m) => `${m.role}: ${m.content}`).join('\n')}\nassistant:`;
    return {
      path: '/completion',
      body: {
        prompt,
        ...(request.grammar === undefined ? {} : { grammar: request.grammar }),
        n_predict: request.maxTokens,
        temperature: request.temperature,
      },
    };
  }

  protected extractContent(body: unknown): Result<string> {
    if (!this.checkBody(LlamaCompletionResponse, body)) {
      return schemaMismatch('llama.cpp response has an unexpected shape');
    }
    return ok((body as { content: string }).content);
  }

  unload(): Promise<Result<void>> {
    return Promise.resolve(
      err(appError('unsupported', 'This runtime cannot unload a model on request')),
    );
  }
}

/** Builds the adapter for one runtime; `onnx-jev` is served by the OpenJev adapter instead. */
export function createLocalRuntimeAdapter(
  kind: LocalRuntime,
  deps: LocalRuntimeAdapterDeps,
): Result<LocalModelProviderPort> {
  switch (kind) {
    case 'ollama':
      return ok(new OllamaAdapter(deps));
    case 'mlx-lm':
      return ok(new MlxLmAdapter(deps));
    case 'llama-cpp':
      return ok(new LlamaCppAdapter(deps));
    case 'vllm':
      return ok(new VllmAdapter(deps));
    case 'onnx-jev':
      return err(
        appError('unsupported', 'The onnx-jev runtime is served by the OpenJev adapter', {
          reason: 'runtime_not_served',
        }),
      );
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

/** Builds a vLLM adapter that also exposes micro-batching. */
export function createVllmBatchAdapter(deps: LocalRuntimeAdapterDeps): VllmAdapter {
  return new VllmAdapter(deps);
}
