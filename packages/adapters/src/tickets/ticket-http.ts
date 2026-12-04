// SPDX-License-Identifier: Apache-2.0
// Bounded JSON-over-HTTPS client shared by the ticket adapters for trackers with their own API:
// credentials arrive as request headers built at call time, reads retry within bounds and a write
// is never replayed once it may have been processed.

import type { Logger } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Clock, type Result } from '@ambrosio/kernel';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { redactSecrets } from '../system/logger';

import {
  TICKET_HTTP_MAX_RETRIES,
  TICKET_HTTP_MAX_RETRY_AFTER_MS,
  TICKET_REQUEST_TIMEOUT_MS,
} from './ticket-write-support';

const DEFAULT_BACKOFF_MS = 1_000;
const MAX_REASON_LENGTH = 200;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export type TicketAuth = Result<{
  readonly headers: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
}>;

export type TicketHttpMethod = 'GET' | 'POST' | 'PUT';

export type TicketHttpDeps = {
  /** Display name used in messages and logs, for example `Linear`. */
  readonly label: string;
  readonly baseUrl: string;
  /**
   * Builds the authentication headers; called for every request so keys are read at call time.
   * `secrets` lists the raw credential values so they can be scrubbed from anything echoed back.
   */
  readonly authHeaders: () => Promise<TicketAuth>;
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeoutMs?: number;
};

export type TicketHttpRequest = {
  readonly method: TicketHttpMethod;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  /** A POST that only reads (for example a GraphQL query) may be retried like a GET. */
  readonly readOnly?: boolean;
};

export type TicketHttpResponse = { readonly status: number; readonly json: unknown };

/** Accepts `https:` only, with loopback `http:` allowed for tests, and no embedded credentials. */
export function normaliseTicketBaseUrl(raw: string): Result<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return err(appError('validation_failed', 'the base url is not a valid url'));
  }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    return err(appError('validation_failed', 'the base url must use https'));
  }
  if (url.username !== '' || url.password !== '') {
    return err(appError('validation_failed', 'the base url must not carry credentials'));
  }
  return ok(`${url.origin}${url.pathname.replace(/\/+$/, '')}`);
}

function parseRetryAfter(header: string | null, now: Date): number | null {
  if (header === null) {
    return null;
  }
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

function isAbort(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) {
    return false;
  }
  const name = (cause as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function scrub(text: string, secrets: readonly string[]): string {
  let result = redactSecrets(text);
  for (const secret of secrets) {
    if (secret !== '') {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result.slice(0, MAX_REASON_LENGTH);
}

function reasonOf(json: unknown, secrets: readonly string[]): string | null {
  if (typeof json === 'string') {
    return scrub(json, secrets);
  }
  if (typeof json !== 'object' || json === null) {
    return null;
  }
  const record = json as Record<string, unknown>;
  for (const field of ['message', 'error']) {
    const value = record[field];
    if (typeof value === 'string') {
      return scrub(value, secrets);
    }
  }
  return null;
}

export class TicketHttpClient {
  private readonly deps: TicketHttpDeps;
  readonly baseUrl: string;

  private constructor(baseUrl: string, deps: TicketHttpDeps) {
    this.baseUrl = baseUrl;
    this.deps = deps;
  }

  static create(deps: TicketHttpDeps): Result<TicketHttpClient> {
    const base = normaliseTicketBaseUrl(deps.baseUrl);
    return base.ok ? ok(new TicketHttpClient(base.value, deps)) : base;
  }

  async request(req: TicketHttpRequest): Promise<Result<TicketHttpResponse>> {
    if (!req.path.startsWith('/') && req.path !== '') {
      return err(appError('validation_failed', 'the request path must start with a slash'));
    }
    const auth = await this.deps.authHeaders();
    if (!auth.ok) {
      return auth;
    }
    const url = new URL(`${this.baseUrl}${req.path}`);
    for (const [name, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(name, String(value));
      }
    }
    const headers: Record<string, string> = { ...auth.value.headers, Accept: 'application/json' };
    const secrets = auth.value.secrets;
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const init: RequestInit = {
      method: req.method,
      headers,
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
    };
    const retryable = req.method === 'GET' || req.readOnly === true;
    for (let attempt = 0; ; attempt += 1) {
      const sent = await this.send(url.toString(), init);
      if (!sent.ok) {
        if (retryable && sent.error === 'network' && attempt < TICKET_HTTP_MAX_RETRIES) {
          await this.deps.sleep(this.delay(null, attempt));
          continue;
        }
        return this.networkFailure(req, retryable, sent.error === 'timeout');
      }
      const response = sent.value;
      const transient = retryable && (response.status === 429 || response.status >= 500);
      if (transient && attempt < TICKET_HTTP_MAX_RETRIES) {
        const header = response.headers.get('retry-after');
        await response.arrayBuffer().catch(() => undefined);
        await this.deps.sleep(this.delay(header, attempt));
        continue;
      }
      return this.settle(req, response, retryable, secrets);
    }
  }

  async getJson<T extends TSchema>(
    path: string,
    schema: T,
    query?: TicketHttpRequest['query'],
  ): Promise<Result<Static<T>>> {
    const response = await this.request({
      method: 'GET',
      path,
      ...(query === undefined ? {} : { query }),
    });
    return response.ok ? this.validate(path, schema, response.value.json) : response;
  }

  /** Sends a JSON body and validates the answer; an unreadable answer to a write is unknown. */
  async sendJson<T extends TSchema>(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown,
    schema: T,
    options: {
      readonly readOnly?: boolean;
      readonly query?: TicketHttpRequest['query'];
    } = {},
  ): Promise<Result<Static<T>>> {
    const response = await this.request({
      method,
      path,
      body,
      ...(options.readOnly === true ? { readOnly: true } : {}),
      ...(options.query === undefined ? {} : { query: options.query }),
    });
    if (!response.ok) {
      return response;
    }
    const checked = this.validate(path, schema, response.value.json);
    if (!checked.ok && options.readOnly !== true) {
      return err(this.unreadableAnswer(method, path, response.value.status));
    }
    return checked;
  }

  private validate<T extends TSchema>(path: string, schema: T, json: unknown): Result<Static<T>> {
    if (!Value.Check(schema, json)) {
      const first = [...Value.Errors(schema, json)][0];
      return err(
        appError('schema_mismatch', 'the response does not have the expected shape', {
          path,
          field: first?.path ?? '',
        }),
      );
    }
    return ok(json);
  }

  private async send(
    url: string,
    init: RequestInit,
  ): Promise<Result<Response, 'timeout' | 'network'>> {
    try {
      const response = await this.deps.fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? TICKET_REQUEST_TIMEOUT_MS),
      });
      return ok(response);
    } catch (cause) {
      return err(isAbort(cause) ? 'timeout' : 'network');
    }
  }

  private delay(header: string | null, attempt: number): number {
    const requested =
      parseRetryAfter(header, this.deps.clock.now()) ?? DEFAULT_BACKOFF_MS * 2 ** attempt;
    return Math.min(requested, TICKET_HTTP_MAX_RETRY_AFTER_MS);
  }

  private unreadableAnswer(method: TicketHttpMethod, path: string, status: number): AppError {
    return appError('unknown_outcome', 'the write was accepted but the answer could not be read', {
      method,
      path,
      status,
    });
  }

  private networkFailure(
    req: Pick<TicketHttpRequest, 'method' | 'path'>,
    retryable: boolean,
    timedOut: boolean,
  ): Result<never> {
    const details = { method: req.method, path: req.path };
    this.deps.logger.warn(`${this.deps.label} request failed before a response`, details);
    if (!retryable) {
      return err(
        appError(
          'unknown_outcome',
          'the write may have been sent but no response was seen',
          details,
        ),
      );
    }
    return err(
      timedOut
        ? appError('timeout', `the ${this.deps.label} request timed out`, details)
        : appError('unavailable', `${this.deps.label} could not be reached`, details),
    );
  }

  private mapStatus(status: number, details: Record<string, unknown>, retryable: boolean): AppError {
    const label = this.deps.label;
    switch (status) {
      case 400:
      case 422:
        return appError('validation_failed', `${label} rejected the request`, details);
      case 401:
        return appError('unavailable', `${label} rejected the credentials; authorise again`, details);
      case 403:
        return appError('forbidden', `${label} denied access to this resource`, details);
      case 404:
        return appError('not_found', `${label} resource not found`, details);
      case 409:
        return appError('conflict', `${label} reported a conflict`, details);
      case 429:
        return appError('rate_limited', `${label} rate limit reached`, details);
      default:
        break;
    }
    if (status >= 500) {
      return retryable
        ? appError('unavailable', `${label} is unavailable`, details)
        : appError('unknown_outcome', 'the write may have been processed', details);
    }
    return appError('external_failed', `${label} answered with an unexpected status`, details);
  }

  private async settle(
    req: TicketHttpRequest,
    response: Response,
    retryable: boolean,
    secrets: readonly string[],
  ): Promise<Result<TicketHttpResponse>> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      return this.networkFailure(req, retryable, false);
    }
    const success = response.status >= 200 && response.status < 300;
    let json: unknown = null;
    if (text.trim() !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        if (success) {
          return err(
            retryable
              ? appError('schema_mismatch', 'the response is not valid JSON', { path: req.path })
              : this.unreadableAnswer(req.method, req.path, response.status),
          );
        }
        json = text;
      }
    }
    if (success) {
      return ok({ status: response.status, json });
    }
    const details: Record<string, unknown> = {
      status: response.status,
      method: req.method,
      path: req.path,
    };
    const reason = reasonOf(json, secrets);
    if (reason !== null) {
      details['reason'] = reason;
    }
    this.deps.logger.warn(`${this.deps.label} request failed`, {
      status: response.status,
      method: req.method,
      path: req.path,
    });
    return err(this.mapStatus(response.status, details, retryable));
  }
}
