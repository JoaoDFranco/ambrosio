// SPDX-License-Identifier: Apache-2.0
// Authenticated HTTP client for the Jira REST v3 and Agile 1.0 APIs: credentials come from the
// workspace keychain at call time, reads retry within bounds and writes are never replayed after
// they may have been processed.

import type { Logger } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Clock, type Result } from '@ambrosio/kernel';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import type { SecretStore } from '../../secrets/keychain';

export const JIRA_MAX_RETRY_AFTER_MS = 60_000;
export const JIRA_MAX_RETRIES = 3;
export const JIRA_MAX_PAGES = 50;
export const JIRA_REQUEST_TIMEOUT_MS = 30_000;
export const JIRA_EMAIL_SECRET = 'jira.email';
export const JIRA_TOKEN_SECRET = 'jira.token';

const DEFAULT_BACKOFF_MS = 1_000;
const MAX_REASONS = 5;
const MAX_REASON_LENGTH = 200;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export type JiraHttpDeps = {
  readonly siteUrl: string;
  readonly workspaceSlug: string;
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeoutMs?: number;
};

export type JiraMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export type JiraRequest = {
  readonly method: JiraMethod;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  /** A POST that only reads (for example a search) may be retried like a GET. */
  readonly readOnly?: boolean;
};

export type JiraResponse = {
  readonly status: number;
  readonly json: unknown;
};

export type JiraPage<T> = {
  readonly items: readonly T[];
  readonly next: string | null;
};

export type JiraCollected<T> = {
  readonly items: readonly T[];
  readonly truncated: boolean;
  readonly next: string | null;
};

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/** Validates the configured site: `https:` only, with loopback `http:` allowed for tests. */
export function normaliseSiteUrl(raw: string): Result<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return err(appError('validation_failed', 'the site url is not a valid url'));
  }
  if (url.protocol !== 'https:' && !isLoopbackHttp(url)) {
    return err(appError('validation_failed', 'the site url must use https'));
  }
  if (url.username !== '' || url.password !== '') {
    return err(appError('validation_failed', 'the site url must not carry credentials'));
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return ok(`${url.origin}${pathname}`);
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
  if (Number.isNaN(at)) {
    return null;
  }
  return Math.max(0, at - now.getTime());
}

function isAbort(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'name' in cause &&
    ((cause as { name?: unknown }).name === 'TimeoutError' ||
      (cause as { name?: unknown }).name === 'AbortError')
  );
}

function reasonsFrom(json: unknown): string[] {
  if (typeof json !== 'object' || json === null) {
    return [];
  }
  const record = json as Record<string, unknown>;
  const reasons: string[] = [];
  const messages = record['errorMessages'];
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (typeof message === 'string') {
        reasons.push(message);
      }
    }
  }
  const fields = record['errors'];
  if (typeof fields === 'object' && fields !== null) {
    for (const [name, message] of Object.entries(fields)) {
      if (typeof message === 'string') {
        reasons.push(`${name}: ${message}`);
      }
    }
  }
  return reasons.slice(0, MAX_REASONS).map((reason) => reason.slice(0, MAX_REASON_LENGTH));
}

/** Client bound to one site and one workspace's credentials. */
export class JiraHttpClient {
  readonly siteUrl: string;
  private readonly deps: JiraHttpDeps;

  private constructor(siteUrl: string, deps: JiraHttpDeps) {
    this.siteUrl = siteUrl;
    this.deps = deps;
  }

  static create(deps: JiraHttpDeps): Result<JiraHttpClient> {
    const site = normaliseSiteUrl(deps.siteUrl);
    if (!site.ok) {
      return site;
    }
    return ok(new JiraHttpClient(site.value, deps));
  }

  /** Sends one request and returns the parsed JSON body (`null` for an empty body). */
  async request(req: JiraRequest): Promise<Result<JiraResponse>> {
    const prepared = await this.prepare(req);
    if (!prepared.ok) {
      return prepared;
    }
    const { url, init } = prepared.value;
    const retryable = req.method === 'GET' || req.readOnly === true;
    for (let attempt = 0; ; attempt += 1) {
      const sent = await this.send(url, init);
      if (!sent.ok) {
        const timedOut = sent.error === 'timeout';
        if (retryable && !timedOut && attempt < JIRA_MAX_RETRIES) {
          await this.deps.sleep(this.delay(null, attempt));
          continue;
        }
        return this.networkFailure(req, retryable, timedOut);
      }
      const response = sent.value;
      if (response.status === 429 || (retryable && response.status === 503)) {
        if (attempt < JIRA_MAX_RETRIES) {
          const header = response.headers.get('retry-after');
          await response.arrayBuffer().catch(() => undefined);
          await this.deps.sleep(this.delay(header, attempt));
          continue;
        }
      }
      return this.settle(req, response, retryable);
    }
  }

  /** GET a JSON document and validate it against `schema`. */
  async getJson<T extends TSchema>(
    path: string,
    schema: T,
    query?: JiraRequest['query'],
  ): Promise<Result<Static<T>>> {
    const response = await this.request({
      method: 'GET',
      path,
      ...(query === undefined ? {} : { query }),
    });
    if (!response.ok) {
      return response;
    }
    return this.validate(path, schema, response.value.json);
  }

  /** Send a JSON body and validate the answer against `schema`. */
  async sendJson<T extends TSchema>(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown,
    schema: T,
    options: { readonly readOnly?: boolean } = {},
  ): Promise<Result<Static<T>>> {
    const response = await this.request({
      method,
      path,
      body,
      ...(options.readOnly === true ? { readOnly: true } : {}),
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

  /** Send a JSON body whose answer is not needed (an empty body is expected). */
  async sendNoContent(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<Result<void>> {
    const response = await this.request({
      method,
      path,
      ...(body === undefined ? {} : { body }),
    });
    return response.ok ? ok(undefined) : response;
  }

  /** Downloads raw bytes, refusing a body larger than `maxBytes`. */
  async getBytes(path: string, maxBytes: number): Promise<Result<Uint8Array>> {
    const prepared = await this.prepare({ method: 'GET', path });
    if (!prepared.ok) {
      return prepared;
    }
    const { url, init } = prepared.value;
    for (let attempt = 0; ; attempt += 1) {
      const sent = await this.send(url, init);
      if (!sent.ok) {
        if (sent.error === 'network' && attempt < JIRA_MAX_RETRIES) {
          await this.deps.sleep(this.delay(null, attempt));
          continue;
        }
        return this.networkFailure({ method: 'GET', path }, true, sent.error === 'timeout');
      }
      const response = sent.value;
      if ((response.status === 429 || response.status === 503) && attempt < JIRA_MAX_RETRIES) {
        const header = response.headers.get('retry-after');
        await response.arrayBuffer().catch(() => undefined);
        await this.deps.sleep(this.delay(header, attempt));
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        return this.statusFailure({ method: 'GET', path }, response.status, null, true);
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > maxBytes) {
        return err(
          appError('validation_failed', 'the download exceeds the size limit', { path, maxBytes }),
        );
      }
      let bytes: Uint8Array | null;
      try {
        bytes = await this.readCapped(response, maxBytes);
      } catch {
        return this.networkFailure({ method: 'GET', path }, true, false);
      }
      if (bytes === null) {
        return err(
          appError('validation_failed', 'the download exceeds the size limit', { path, maxBytes }),
        );
      }
      return ok(bytes);
    }
  }

  /** Reads a body chunk by chunk and stops as soon as it passes `maxBytes` (`null`). */
  private async readCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
    if (response.body === null) {
      return new Uint8Array(0);
    }
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
      if (done || value === undefined) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  /**
   * Follows a paged listing until it ends or {@link JIRA_MAX_PAGES} pages were read; the result
   * says when it stopped early.
   */
  async collectPages<T>(
    fetchPage: (cursor: string | null) => Promise<Result<JiraPage<T>>>,
    start: string | null = null,
  ): Promise<Result<JiraCollected<T>>> {
    const items: T[] = [];
    let cursor = start;
    for (let page = 0; page < JIRA_MAX_PAGES; page += 1) {
      const fetched = await fetchPage(cursor);
      if (!fetched.ok) {
        return fetched;
      }
      items.push(...fetched.value.items);
      cursor = fetched.value.next;
      if (cursor === null) {
        return ok({ items, truncated: false, next: null });
      }
    }
    return ok({ items, truncated: true, next: cursor });
  }

  /** Lists a `startAt`/`maxResults`/`total` endpoint, reading `itemsKey` of each page. */
  collectOffsetPages<T extends TSchema>(
    path: string,
    itemsKey: string,
    itemSchema: T,
    query: Readonly<Record<string, string | number | undefined>> = {},
    pageSize = 50,
  ): Promise<Result<JiraCollected<Static<T>>>> {
    return this.collectPages<Static<T>>(async (cursor) => {
      const startAt = cursor === null ? 0 : Number(cursor);
      const response = await this.request({
        method: 'GET',
        path,
        query: { ...query, startAt, maxResults: pageSize },
      });
      if (!response.ok) {
        return response;
      }
      const json = response.value.json;
      const record =
        typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
      const raw = record[itemsKey];
      if (!Array.isArray(raw)) {
        return err(appError('schema_mismatch', 'the listing has no items array', { path }));
      }
      const items: Static<T>[] = [];
      for (const entry of raw as readonly unknown[]) {
        const checked = this.validate(path, itemSchema, entry);
        if (!checked.ok) {
          return checked;
        }
        items.push(checked.value);
      }
      const total = typeof record['total'] === 'number' ? record['total'] : null;
      const isLast = record['isLast'] === true;
      const reached = startAt + raw.length;
      const done = isLast || raw.length === 0 || (total !== null && reached >= total);
      return ok({ items, next: done ? null : String(reached) });
    });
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

  private async prepare(
    req: JiraRequest,
  ): Promise<Result<{ readonly url: string; readonly init: RequestInit }>> {
    if (!req.path.startsWith('/')) {
      return err(appError('validation_failed', 'the request path must start with a slash'));
    }
    const email = await this.deps.secrets.get(JIRA_EMAIL_SECRET);
    if (!email.ok) {
      return email;
    }
    const token = await this.deps.secrets.get(JIRA_TOKEN_SECRET);
    if (!token.ok) {
      return token;
    }
    if (email.value === null || token.value === null) {
      return err(
        appError('precondition_failed', 'the Jira credentials are not stored for this workspace', {
          workspace: this.deps.workspaceSlug,
        }),
      );
    }
    const url = new URL(`${this.siteUrl}${req.path}`);
    for (const [name, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(name, String(value));
      }
    }
    const credentials = Buffer.from(
      `${email.value.reveal()}:${token.value.reveal()}`,
      'utf8',
    ).toString('base64');
    const headers: Record<string, string> = {
      Authorization: `Basic ${credentials}`,
      Accept: 'application/json',
    };
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const init: RequestInit = {
      method: req.method,
      headers,
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
    };
    return ok({ url: url.toString(), init });
  }

  private async send(
    url: string,
    init: RequestInit,
  ): Promise<Result<Response, 'timeout' | 'network'>> {
    try {
      const response = await this.deps.fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? JIRA_REQUEST_TIMEOUT_MS),
      });
      return ok(response);
    } catch (cause) {
      return err(isAbort(cause) ? 'timeout' : 'network');
    }
  }

  private delay(header: string | null, attempt: number): number {
    const requested =
      parseRetryAfter(header, this.deps.clock.now()) ?? DEFAULT_BACKOFF_MS * 2 ** attempt;
    return Math.min(requested, JIRA_MAX_RETRY_AFTER_MS);
  }

  /** A write that got a success status whose answer cannot be used may still have taken effect. */
  private unreadableAnswer(method: JiraMethod, path: string, status: number): AppError {
    return appError('unknown_outcome', 'the write was accepted but the answer could not be read', {
      method,
      path,
      status,
    });
  }

  private networkFailure(
    req: Pick<JiraRequest, 'method' | 'path'>,
    retryable: boolean,
    timedOut: boolean,
  ): Result<never> {
    const details = { method: req.method, path: req.path };
    this.deps.logger.warn('jira request failed before a response', details);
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
        ? appError('timeout', 'the Jira request timed out', details)
        : appError('unavailable', 'Jira could not be reached', details),
    );
  }

  private statusFailure(
    req: Pick<JiraRequest, 'method' | 'path'>,
    status: number,
    json: unknown,
    retryable: boolean,
  ): Result<never> {
    const details: Record<string, unknown> = { status, method: req.method, path: req.path };
    const reasons = reasonsFrom(json);
    if (reasons.length > 0) {
      details['reasons'] = reasons;
    }
    this.deps.logger.warn('jira request failed', { status, method: req.method, path: req.path });
    return err(this.mapStatus(status, details, retryable));
  }

  private mapStatus(
    status: number,
    details: Record<string, unknown>,
    retryable: boolean,
  ): AppError {
    switch (status) {
      case 400:
        return appError('validation_failed', 'Jira rejected the request', details);
      case 401:
        return appError('unavailable', 'Jira rejected the credentials; authorise again', details);
      case 403:
        return appError('forbidden', 'Jira denied access to this resource', details);
      case 404:
        return appError('not_found', 'Jira resource not found', details);
      case 409:
        return appError('conflict', 'Jira reported a conflict', details);
      case 429:
        return appError('rate_limited', 'Jira rate limit reached', details);
      default:
        break;
    }
    if (status >= 500) {
      return retryable
        ? appError('unavailable', 'Jira is unavailable', details)
        : appError('unknown_outcome', 'the write may have been processed', details);
    }
    return appError('external_failed', 'Jira answered with an unexpected status', details);
  }

  private async settle(
    req: JiraRequest,
    response: Response,
    retryable: boolean,
  ): Promise<Result<JiraResponse>> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      return this.networkFailure(req, retryable, false);
    }
    let json: unknown = null;
    if (text.trim() !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        if (response.status >= 200 && response.status < 300) {
          return err(
            retryable
              ? appError('schema_mismatch', 'the response is not valid JSON', { path: req.path })
              : this.unreadableAnswer(req.method, req.path, response.status),
          );
        }
      }
    }
    if (response.status >= 200 && response.status < 300) {
      return ok({ status: response.status, json });
    }
    return this.statusFailure(req, response.status, json, retryable);
  }
}
