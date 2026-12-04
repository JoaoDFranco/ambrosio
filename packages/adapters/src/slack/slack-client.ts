// SPDX-License-Identifier: Apache-2.0
// Slack Web API delivery for approved outbox messages: the payload is sent byte for byte, an
// ambiguous send is reported as indeterminate and never repeated.

import type { Logger } from '@ambrosio/app-kit';
import type {
  SlackDeepLinks,
  SlackPostOutcome,
  SlackPostPayload,
  SlackPoster,
} from '@ambrosio/app-platform';
import type { Clock } from '@ambrosio/kernel';

import type { SecretStore } from '../secrets/keychain';
import { createSecretRedactor } from '../secrets/redact';

export const SLACK_REQUEST_TIMEOUT_MS = 15_000;
export const SLACK_MAX_RESPONSE_BYTES = 1_048_576;
export const SLACK_BOT_TOKEN_SECRET = 'slack.bot.token';
export const SLACK_API_BASE_URL = 'https://slack.com/api';

export type SlackWebClientDeps = {
  readonly workspaceSlug: string;
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly deepLinks: SlackDeepLinks;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
};

type PostMessageBody = {
  readonly channel: string;
  readonly text: string;
  readonly blocks?: readonly unknown[];
  readonly thread_ts?: string;
};

type SlackReply =
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'json'; readonly json: Record<string, unknown> };

function errorChain(cause: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

function isConnectionRefused(cause: unknown): boolean {
  return errorChain(cause).some(
    (entry) => typeof entry === 'object' && (entry as { code?: unknown }).code === 'ECONNREFUSED',
  );
}

/** Posts approved messages with `chat.postMessage`; the outbox service owns approval checks. */
export class SlackWebClient implements SlackPoster {
  private readonly deps: SlackWebClientDeps;
  private readonly redactor = createSecretRedactor();

  constructor(deps: SlackWebClientDeps) {
    this.deps = deps;
  }

  async post(payload: SlackPostPayload, idempotencyKey: string): Promise<SlackPostOutcome> {
    const token = await this.readToken();
    if (token === null) {
      return { kind: 'rejected', statusCode: 0, beforeSideEffect: true };
    }
    const body = this.buildBody(payload);
    if (body === null) {
      this.log('warn', 'slack post refused: thread destination has no thread timestamp', {
        idempotencyKey,
      });
      return { kind: 'rejected', statusCode: 0, beforeSideEffect: true };
    }

    let response: Response;
    try {
      response = await this.deps.fetchFn(`${this.baseUrl()}/chat.postMessage`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? SLACK_REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      const sent = !isConnectionRefused(cause);
      this.log('warn', 'slack post outcome is unknown', {
        idempotencyKey,
        sent,
        reason: cause instanceof Error ? cause.message : 'request failed',
      });
      return { kind: 'indeterminate', sent };
    }

    if (response.status === 429) {
      this.log('warn', 'slack post rate limited', {
        idempotencyKey,
        retryAfter: response.headers.get('retry-after') ?? 'unspecified',
      });
      return { kind: 'rejected', statusCode: 429, beforeSideEffect: true };
    }
    if (response.status >= 500) {
      this.log('warn', 'slack post failed after send', { idempotencyKey, status: response.status });
      return { kind: 'indeterminate', sent: true };
    }

    const reply = await this.readJson(response);
    if (reply.kind === 'unreadable') {
      this.log('warn', 'slack post response was unreadable', {
        idempotencyKey,
        status: response.status,
      });
      return { kind: 'indeterminate', sent: true };
    }
    const json = reply.json;
    if (json['ok'] !== true) {
      const error = typeof json['error'] === 'string' ? json['error'] : 'unknown_error';
      this.log('warn', 'slack rejected the post', {
        idempotencyKey,
        status: response.status,
        error,
      });
      return { kind: 'rejected', statusCode: response.status, beforeSideEffect: true };
    }
    const ts = json['ts'];
    if (typeof ts !== 'string' || ts === '') {
      this.log('warn', 'slack post confirmation carried no timestamp', { idempotencyKey });
      return { kind: 'indeterminate', sent: true };
    }
    const channel =
      typeof json['channel'] === 'string' && json['channel'] !== ''
        ? json['channel']
        : payload.destination.to;
    const permalink = await this.fetchPermalink(token, channel, ts, payload);
    this.log('info', 'slack post confirmed', { idempotencyKey, ts });
    return { kind: 'confirmed', ts, permalink };
  }

  private baseUrl(): string {
    return (this.deps.apiBaseUrl ?? SLACK_API_BASE_URL).replace(/\/+$/, '');
  }

  private async readToken(): Promise<string | null> {
    const secret = await this.deps.secrets.get(SLACK_BOT_TOKEN_SECRET);
    if (!secret.ok || secret.value === null) {
      this.log('warn', 'slack bot token is unavailable', {
        key: `com.ambrosio.ws.${this.deps.workspaceSlug}.${SLACK_BOT_TOKEN_SECRET}`,
        status: 'unavailable',
      });
      return null;
    }
    this.redactor.remember(secret.value);
    return secret.value.reveal();
  }

  private buildBody(payload: SlackPostPayload): PostMessageBody | null {
    const { destination } = payload;
    const base = { channel: destination.to, text: payload.text };
    const withBlocks = payload.blocks === null ? base : { ...base, blocks: payload.blocks };
    if (destination.type !== 'thread') {
      return withBlocks;
    }
    if (destination.threadTs === undefined || destination.threadTs === '') {
      return null;
    }
    return { ...withBlocks, thread_ts: destination.threadTs };
  }

  private async readJson(response: Response): Promise<SlackReply> {
    try {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > SLACK_MAX_RESPONSE_BYTES) {
        return { kind: 'unreadable' };
      }
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { kind: 'unreadable' };
      }
      return { kind: 'json', json: parsed as Record<string, unknown> };
    } catch {
      return { kind: 'unreadable' };
    }
  }

  private async fetchPermalink(
    token: string,
    channel: string,
    ts: string,
    payload: SlackPostPayload,
  ): Promise<string> {
    try {
      const query = new URLSearchParams({ channel, message_ts: ts });
      const response = await this.deps.fetchFn(
        `${this.baseUrl()}/chat.getPermalink?${query.toString()}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(this.deps.timeoutMs ?? SLACK_REQUEST_TIMEOUT_MS),
        },
      );
      const reply = await this.readJson(response);
      if (
        reply.kind === 'json' &&
        reply.json['ok'] === true &&
        typeof reply.json['permalink'] === 'string' &&
        reply.json['permalink'] !== ''
      ) {
        return reply.json['permalink'];
      }
      this.log('warn', 'slack permalink lookup failed; using the deep link', {});
    } catch {
      this.log('warn', 'slack permalink lookup failed; using the deep link', {});
    }
    try {
      return this.deps.deepLinks.build(payload.destination);
    } catch {
      return `https://app.slack.com/client/${channel}/p${ts.replace('.', '')}`;
    }
  }

  private log(
    level: 'info' | 'warn',
    message: string,
    fields: Record<string, string | number | boolean>,
  ): void {
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      safe[key] = typeof value === 'string' ? this.redactor.redact(value) : value;
    }
    safe['at'] = this.deps.clock.now().toISOString();
    this.deps.logger[level](this.redactor.redact(message), safe);
  }
}
