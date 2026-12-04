// SPDX-License-Identifier: Apache-2.0
// Chat-completions provider for a local loopback runtime or an approved HTTPS API route.

import { request as httpsRequest } from 'node:https';

import type { Logger } from '@ambrosio/app-kit';
import type {
  ModelProviders,
  ProviderOutput,
  RouteProviderKind,
  StorageScope,
} from '@ambrosio/app-platform';
import { appError, err, ok, sha256Hex, type Clock, type Result } from '@ambrosio/kernel';
import type { Classification, HardwareTier } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import {
  LOCAL_MODEL_MAX_RESPONSE_BYTES,
  type AdmissionLane,
  type LocalRuntimeMonitor,
  type LoopbackGuard,
  type LoopbackRequest,
  type LoopbackResponse,
  type LoopbackTransport,
} from '../local-models/loopback-and-runtime-monitor.js';
export { isLoopbackBaseUrl } from '../local-models/loopback-and-runtime-monitor.js';
import type { SecretValue } from '../secrets/keychain.js';

/** A hosted or local chat completion that takes longer than a minute is treated as hung. */
export const MODEL_REQUEST_TIMEOUT_MS = 60_000;

export type HttpsTransport = (url: URL, req: LoopbackRequest) => Promise<Result<LoopbackResponse>>;

/** HTTPS transport over `node:https`; redirects are refused and the body is size-capped. */
export function defaultHttpsTransport(
  url: URL,
  req: LoopbackRequest,
): Promise<Result<LoopbackResponse>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Result<LoopbackResponse>): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const body = req.body === undefined ? undefined : Buffer.from(req.body, 'utf8');
    const headers: Record<string, string | number> = { ...(req.headers ?? {}) };
    if (body !== undefined) {
      headers['content-length'] = body.length;
    }
    const outgoing = httpsRequest(
      url,
      { method: req.method, headers, agent: false },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          finish(
            err(
              appError('forbidden', 'Provider attempted a redirect', {
                reason: 'redirect_refused',
              }),
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > LOCAL_MODEL_MAX_RESPONSE_BYTES) {
            outgoing.destroy();
            finish(
              err(
                appError('external_failed', 'Provider response exceeded the size cap', {
                  reason: 'response_too_large',
                }),
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const retryRaw = response.headers['retry-after'];
          const retry = typeof retryRaw === 'string' ? Number(retryRaw) : Number.NaN;
          if (status < 200 || status >= 300) {
            finish(
              err(
                appError('external_failed', 'Provider returned a failure status', {
                  status,
                  ...(Number.isFinite(retry) && retry >= 0
                    ? { retryAfterSeconds: Math.ceil(retry) }
                    : {}),
                }),
              ),
            );
            return;
          }
          finish(ok({ status, body: text, headers: {} }));
        });
        response.on('error', () => {
          finish(err(appError('external_failed', 'Provider response failed')));
        });
      },
    );
    outgoing.setTimeout(req.timeoutMs ?? MODEL_REQUEST_TIMEOUT_MS, () => {
      outgoing.destroy();
      finish(err(appError('timeout', 'Provider request timed out')));
    });
    outgoing.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ECONNREFUSED' || cause.code === 'ENOTFOUND') {
        finish(err(appError('unavailable', 'Provider refused the connection')));
        return;
      }
      finish(err(appError('external_failed', 'Provider request failed')));
    });
    if (body !== undefined) {
      outgoing.write(body);
    }
    outgoing.end();
  });
}

export type OpenAiCompatibleDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly guard: LoopbackGuard;
  readonly monitor: LocalRuntimeMonitor;
  readonly loopbackTransport: LoopbackTransport;
  readonly httpsTransport: HttpsTransport;
  readonly toggles: { isOn(key: string): boolean };
  /** Workspace-scoped secret store: names resolve under the workspace keychain service. */
  readonly secrets: { get(name: string): Promise<Result<SecretValue | null>> };
  /** True when the workspace approved this base URL as an API route. */
  readonly isApprovedApiProvider: (baseUrl: string) => boolean;
  readonly signal?: AbortSignal;
};

const ChatResponse = Type.Object({
  choices: Type.Array(Type.Object({ message: Type.Object({ content: Type.String() }) }), {
    minItems: 1,
  }),
  usage: Type.Object({
    prompt_tokens: Type.Integer({ minimum: 0 }),
    completion_tokens: Type.Integer({ minimum: 0 }),
  }),
});

type ChatMessage = { readonly role: 'system' | 'user' | 'assistant'; readonly content: string };

type CallSettings = {
  readonly baseUrl: string;
  readonly temperature: number | undefined;
  readonly maxTokens: number | undefined;
  readonly responseFormat: unknown;
  readonly lane: AdmissionLane;
  readonly classification: Classification;
  readonly storageScope: StorageScope;
  readonly hardwareTier: HardwareTier;
  readonly assignedTier: 'L1' | 'L2';
  readonly credentialKey: string | undefined;
};

const CLASSIFICATIONS: readonly string[] = ['public', 'internal', 'confidential', 'restricted'];
const STORAGE_SCOPES: readonly string[] = ['brain', 'external_sidecar', 'ephemeral'];
const ADMISSION_LANES: readonly string[] = ['interactive', 'gate', 'background'];
const HARDWARE_TIERS: readonly string[] = ['le_4gb', 'gb_8_12', 'gb_16_32', 'gb_48_plus'];

function readSettings(params: Record<string, unknown> | undefined): Result<CallSettings> {
  const baseUrl = params?.['baseUrl'];
  if (typeof baseUrl !== 'string' || baseUrl === '') {
    return err(appError('validation_failed', 'Model call needs a base URL'));
  }
  const classification = params?.['classification'];
  if (
    typeof classification !== 'string' ||
    !CLASSIFICATIONS.includes(classification)
  ) {
    return err(appError('validation_failed', 'Model call needs a known classification'));
  }
  const storageScope = params?.['storageScope'];
  if (
    typeof storageScope !== 'string' ||
    !STORAGE_SCOPES.includes(storageScope)
  ) {
    return err(appError('validation_failed', 'Model call needs a known storage scope'));
  }
  const laneRaw = params?.['lane'];
  const lane: AdmissionLane =
    typeof laneRaw === 'string' && ADMISSION_LANES.includes(laneRaw)
      ? (laneRaw as AdmissionLane)
      : 'background';
  const tierRaw = params?.['assignedTier'];
  if (tierRaw !== 'L1' && tierRaw !== 'L2') {
    return err(appError('validation_failed', 'Model call needs assignedTier L1 or L2'));
  }
  const hardwareTier = params?.['hardwareTier'];
  if (
    typeof hardwareTier !== 'string' ||
    !HARDWARE_TIERS.includes(hardwareTier)
  ) {
    return err(appError('validation_failed', 'Model call needs a known hardware tier'));
  }
  const temperature = params?.['temperature'];
  const maxTokens = params?.['maxTokens'];
  const credentialKey = params?.['credentialKey'];
  return ok({
    baseUrl: baseUrl.replace(/\/+$/, ''),
    temperature: typeof temperature === 'number' ? temperature : undefined,
    maxTokens: typeof maxTokens === 'number' ? maxTokens : undefined,
    responseFormat: params?.['responseFormat'],
    lane,
    classification: classification as Classification,
    storageScope: storageScope as StorageScope,
    hardwareTier: hardwareTier as HardwareTier,
    assignedTier: tierRaw,
    credentialKey: typeof credentialKey === 'string' ? credentialKey : undefined,
  });
}

function toMessages(input: unknown): Result<readonly ChatMessage[]> {
  if (typeof input === 'string') {
    return ok([{ role: 'user', content: input }]);
  }
  if (input !== null && typeof input === 'object' && 'messages' in input) {
    const messages: unknown = (input).messages;
    if (
      Array.isArray(messages) &&
      messages.every(
        (m) =>
          m !== null &&
          typeof m === 'object' &&
          typeof (m as { content?: unknown }).content === 'string' &&
          ['system', 'user', 'assistant'].includes((m as { role?: string }).role ?? ''),
      )
    ) {
      return ok(messages as readonly ChatMessage[]);
    }
  }
  return err(appError('validation_failed', 'Model input must be text or a message list'));
}

export class OpenAiCompatibleProvider implements ModelProviders {
  private readonly deps: OpenAiCompatibleDeps;

  constructor(deps: OpenAiCompatibleDeps) {
    this.deps = deps;
  }

  async call(
    provider: RouteProviderKind,
    model: string,
    params: Record<string, unknown> | undefined,
    input: unknown,
  ): Promise<Result<ProviderOutput>> {
    if (provider !== 'local' && provider !== 'api') {
      return err(
        appError('invariant_violated', 'This provider serves only local and api routes', {
          provider,
        }),
      );
    }
    const settings = readSettings(params);
    if (!settings.ok) {
      return settings;
    }
    if (settings.value.lane === 'interactive') {
      return err(
        appError('invariant_violated', 'Interactive turns run only through harnesses', {
          reason: 'interactive_lane_refused',
        }),
      );
    }
    const messages = toMessages(input);
    if (!messages.ok) {
      return messages;
    }
    const startedMs = this.deps.clock.now().getTime();
    const body = JSON.stringify({
      model,
      messages: messages.value,
      ...(settings.value.temperature === undefined
        ? {}
        : { temperature: settings.value.temperature }),
      ...(settings.value.maxTokens === undefined ? {} : { max_tokens: settings.value.maxTokens }),
      ...(settings.value.responseFormat === undefined
        ? {}
        : { response_format: settings.value.responseFormat }),
    });
    const response =
      provider === 'local'
        ? await this.sendLocal(settings.value, body)
        : await this.sendApi(settings.value, body);
    if (!response.ok) {
      return response;
    }
    const parsed = this.parseResponse(response.value.body);
    if (!parsed.ok) {
      return parsed;
    }
    const latencyMs = Math.max(0, this.deps.clock.now().getTime() - startedMs);
    this.deps.logger.info('model_call_completed', {
      provider,
      model,
      latencyMs,
      requestBytes: Buffer.byteLength(body),
      requestSha256: sha256Hex(body),
      responseBytes: Buffer.byteLength(response.value.body),
      responseSha256: sha256Hex(response.value.body),
    });
    return ok({
      output: parsed.value.content,
      tokens: parsed.value.tokens,
      cost: 0,
      outputClassification: settings.value.classification,
    });
  }

  private parseResponse(text: string): Result<{ content: string; tokens: number }> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return err(appError('schema_mismatch', 'Provider returned a body that is not JSON'));
    }
    if (!Value.Check(ChatResponse, json)) {
      return err(appError('schema_mismatch', 'Provider response has an unexpected shape'));
    }
    const typed = json;
    const first = typed.choices[0];
    if (first === undefined) {
      return err(appError('schema_mismatch', 'Provider response has no choices'));
    }
    return ok({
      content: first.message.content,
      tokens: typed.usage.prompt_tokens + typed.usage.completion_tokens,
    });
  }

  private async sendLocal(settings: CallSettings, body: string): Promise<Result<LoopbackResponse>> {
    const location = await this.deps.guard.check(settings.baseUrl, {
      classification: settings.classification,
      storageScope: settings.storageScope,
    });
    if (!location.ok) {
      return location;
    }
    const lease = await this.deps.monitor.admit({
      tier: settings.assignedTier,
      lane: settings.lane,
      hardwareTier: settings.hardwareTier,
      signal: this.deps.signal ?? new AbortController().signal,
    });
    if (!lease.ok) {
      return lease;
    }
    try {
      const result = await this.deps.loopbackTransport(location.value.endpoint, {
        method: 'POST',
        path: `${location.value.basePath}/chat/completions`,
        headers: { 'content-type': 'application/json' },
        body,
        timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
      });
      return result.ok ? result : this.mapFailure(result.error);
    } finally {
      lease.value.release();
    }
  }

  private async sendApi(settings: CallSettings, body: string): Promise<Result<LoopbackResponse>> {
    if (!this.deps.toggles.isOn('models.api')) {
      return err(
        appError('toggle_off', 'API model calls are switched off', { toggle: 'models.api' }),
      );
    }
    let url: URL;
    try {
      url = new URL(`${settings.baseUrl}/chat/completions`);
    } catch {
      return err(appError('validation_failed', 'API base URL is not a valid URL'));
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      return err(appError('forbidden', 'API routes must use HTTPS without credentials in the URL'));
    }
    if (!this.deps.isApprovedApiProvider(settings.baseUrl)) {
      return err(
        appError('forbidden', 'API base URL is not an approved provider', {
          reason: 'provider_not_approved',
        }),
      );
    }
    if (settings.credentialKey === undefined) {
      return err(appError('validation_failed', 'API calls need a credential key'));
    }
    const secret = await this.deps.secrets.get(settings.credentialKey);
    if (!secret.ok) {
      return secret;
    }
    if (secret.value === null) {
      return err(
        appError('unavailable', 'API credential is not stored', {
          credentialKey: settings.credentialKey,
        }),
      );
    }
    const result = await this.deps.httpsTransport(url, {
      method: 'POST',
      path: `${url.pathname}${url.search}`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret.value.reveal()}`,
      },
      body,
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    });
    return result.ok ? result : this.mapFailure(result.error);
  }

  private mapFailure(error: {
    readonly code: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }): Result<never> {
    const status = error.details?.['status'];
    if (status === 429) {
      const retry = error.details?.['retryAfterSeconds'];
      return err(
        appError('rate_limited', 'Provider rate limit reached', {
          status,
          ...(typeof retry === 'number' ? { retryAfterSeconds: retry } : {}),
        }),
      );
    }
    if (status === 401 || status === 403) {
      return err(appError('forbidden', 'Provider refused the credentials', { status }));
    }
    const code = error.code;
    if (code === 'unavailable') {
      return err(appError('unavailable', 'Provider is unavailable'));
    }
    if (code === 'timeout') {
      return err(appError('timeout', 'Provider request timed out'));
    }
    if (code === 'forbidden') {
      return err(appError('forbidden', 'Provider response was refused', error.details));
    }
    return err(
      appError(
        'external_failed',
        'Provider call failed',
        status === undefined ? undefined : { status },
      ),
    );
  }
}
