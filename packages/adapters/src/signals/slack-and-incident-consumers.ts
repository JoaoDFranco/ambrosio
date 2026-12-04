// SPDX-License-Identifier: Apache-2.0
// Signal consumers that dial out to Slack Socket Mode and to incident feeds. Shared consumer
// plumbing lives here too: a buffer of fetched-but-uncommitted items, duplicate suppression and
// acknowledgement after the bus has committed the offset.

import type { Logger } from '@ambrosio/app-kit';
import type { ConsumedBatch, ConsumedItem, SignalConsumerPort } from '@ambrosio/app-platform';
import { appError, err, ok, type AppError, type Clock, type Result } from '@ambrosio/kernel';
import type { SignalConnectorKind, SignalEnvelope, SignalLane } from '@ambrosio/schemas';

import type { SecretStore } from '../secrets/keychain';
import { redactText } from '../secrets/redact';

export const SIGNAL_MAX_PENDING = 1_000;
export const SIGNAL_SEEN_CAPACITY = 10_000;
export const SIGNAL_RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 4_000, 16_000];
export const SLACK_APP_TOKEN_SECRET = 'slack.app.token';
export const INCIDENT_IO_API_KEY_SECRET = 'incidentio.api.key';
export const PAGERDUTY_API_KEY_SECRET = 'pagerduty.api.key';
export const SLACK_CONNECTIONS_OPEN_URL = 'https://slack.com/api/apps.connections.open';
export const INCIDENT_IO_INCIDENTS_URL = 'https://api.incident.io/v2/incidents';
export const PAGERDUTY_INCIDENTS_URL = 'https://api.pagerduty.com/incidents';
export const SIGNAL_HTTP_TIMEOUT_MS = 15_000;
export const SIGNAL_HTTP_MAX_RESPONSE_BYTES = 8_388_608;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export type SignalEnvelopeFields = {
  readonly connectorId: string;
  readonly connectorKind: SignalConnectorKind;
  readonly externalEventId: string;
  readonly externalEntityId: string;
  readonly topicOrChannel: string;
  readonly eventType: string;
  readonly severity?: string;
  readonly serviceTag?: string;
  readonly repoSlug?: string;
  readonly senderIsBot?: boolean;
  readonly lane?: SignalLane;
  readonly occurredAt: Date;
  readonly receivedAt: Date;
  readonly payload: unknown;
};

/** Normalises one external event; the payload stays opaque data. */
export function buildSignalEnvelope(fields: SignalEnvelopeFields): SignalEnvelope {
  return {
    connectorId: fields.connectorId,
    connectorKind: fields.connectorKind,
    externalEventId: fields.externalEventId,
    externalEntityId: fields.externalEntityId,
    topicOrChannel: fields.topicOrChannel,
    eventType: fields.eventType,
    ...(fields.severity === undefined ? {} : { severity: fields.severity }),
    ...(fields.serviceTag === undefined ? {} : { serviceTag: fields.serviceTag }),
    ...(fields.repoSlug === undefined ? {} : { repoSlug: fields.repoSlug }),
    senderIsBot: fields.senderIsBot ?? false,
    lane: fields.lane ?? 'live',
    occurredAt: fields.occurredAt.toISOString(),
    receivedAt: fields.receivedAt.toISOString(),
    payload: fields.payload,
    classification: 'internal',
  };
}

/** One fetched event. `onCommit` runs once the bus has committed an offset at or past it. */
export type SourceRecord = {
  readonly dedupKey: string;
  readonly partition: string;
  readonly offset: bigint;
  readonly envelope: unknown;
  onCommit?: () => Promise<Result<void>>;
};

export type FetchInput = { readonly maxItems: number; readonly signal?: AbortSignal };

/** Bounded queue that push-style sources fill and `fetchRecords` drains. */
export class PushInbox<T> {
  private readonly items: T[] = [];
  private waiters: (() => void)[] = [];
  private readonly limit: number;

  constructor(limit: number = SIGNAL_MAX_PENDING) {
    this.limit = limit;
  }

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
  }

  drain(max: number): T[] {
    const taken = this.items.splice(0, max);
    const released = this.waiters;
    this.waiters = [];
    for (const release of released) {
      release();
    }
    return taken;
  }

  /** Resolves once the queue has room, so a fast source cannot grow memory without bound. */
  async waitForRoom(): Promise<void> {
    while (this.items.length >= this.limit) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  releaseWaiters(): void {
    const released = this.waiters;
    this.waiters = [];
    for (const release of released) {
      release();
    }
  }
}

export type BufferedConsumerDeps = {
  readonly connectorId: string;
  readonly clock: Clock;
  readonly logger: Logger;
};

/**
 * Base for consumers whose sources are fetched in chunks. Items stay buffered until the bus
 * commits their offset, so a failed persistence is simply redelivered on the next poll; the bus
 * stores each source event once.
 */
export abstract class BufferedSignalConsumer implements SignalConsumerPort {
  readonly connectorId: string;
  abstract readonly kind: SignalConnectorKind;
  protected readonly clock: Clock;
  protected readonly logger: Logger;
  private readonly pending: SourceRecord[] = [];
  private readonly seen = new Set<string>();
  private readonly offsets = new Map<string, bigint>();
  private closed = false;

  protected constructor(deps: BufferedConsumerDeps) {
    this.connectorId = deps.connectorId;
    this.clock = deps.clock;
    this.logger = deps.logger;
  }

  protected abstract fetchRecords(input: FetchInput): Promise<Result<readonly SourceRecord[]>>;

  protected abstract shutdown(): Promise<Result<void>>;

  /** Called before buffered items are released; a source with its own commit protocol overrides it. */
  protected commitSource(input: { partition: string; offset: bigint }): Promise<Result<void>> {
    void input;
    return Promise.resolve(ok(undefined));
  }

  /** Monotonic per-partition offsets that stay ahead of earlier runs because they start at the clock. */
  protected nextOffset(partition: string): bigint {
    const previous = this.offsets.get(partition);
    const next =
      previous === undefined ? BigInt(this.clock.now().getTime()) * 1_000n : previous + 1n;
    this.offsets.set(partition, next);
    return next;
  }

  protected log(
    level: 'info' | 'warn',
    message: string,
    fields: Record<string, unknown> = {},
  ): void {
    const safe: Record<string, unknown> = { connectorId: this.connectorId };
    for (const [key, value] of Object.entries(fields)) {
      safe[key] = typeof value === 'string' ? redactText(value) : value;
    }
    this.logger[level](redactText(message), safe);
  }

  protected failure(code: AppError['code'], message: string, cause?: unknown): Result<never> {
    const text = cause instanceof Error ? redactText(cause.message) : undefined;
    return err(appError(code, redactText(message), undefined, text));
  }

  async poll(input: { maxItems: number; signal?: AbortSignal }): Promise<Result<ConsumedBatch>> {
    if (this.closed) {
      return err(appError('cancelled', 'The consumer is closed'));
    }
    if (input.signal?.aborted === true) {
      return err(appError('cancelled', 'The poll was aborted'));
    }
    const room = input.maxItems - this.pending.length;
    if (room > 0) {
      const fetched = await this.fetchRecords({
        maxItems: room,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!fetched.ok) {
        if (this.pending.length === 0) {
          return fetched;
        }
      } else {
        await this.admit(fetched.value);
      }
    }
    const items: ConsumedItem[] = this.pending.slice(0, input.maxItems).map((record) => ({
      envelope: record.envelope,
      offset: record.offset,
      partition: record.partition,
    }));
    return ok({ connectorId: this.connectorId, items });
  }

  async commit(input: { partition: string; offset: bigint }): Promise<Result<void>> {
    const committed = await this.commitSource(input);
    if (!committed.ok) {
      return committed;
    }
    const released = this.pending
      .filter((record) => record.partition === input.partition && record.offset <= input.offset)
      .sort((a, b) => (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0));
    for (const record of released) {
      const finished = record.onCommit === undefined ? ok(undefined) : await record.onCommit();
      if (!finished.ok) {
        return finished;
      }
      this.pending.splice(this.pending.indexOf(record), 1);
    }
    return ok(undefined);
  }

  async close(): Promise<Result<void>> {
    this.closed = true;
    return this.shutdown();
  }

  private async admit(records: readonly SourceRecord[]): Promise<void> {
    for (const record of records) {
      const queued = this.pending.find((entry) => entry.dedupKey === record.dedupKey);
      if (queued !== undefined) {
        if (record.onCommit !== undefined) {
          queued.onCommit = record.onCommit;
        }
        continue;
      }
      if (this.seen.has(record.dedupKey)) {
        if (record.onCommit !== undefined) {
          const finished = await record.onCommit();
          if (!finished.ok) {
            this.log('warn', 'acknowledging a duplicate event failed', {
              code: finished.error.code,
            });
          }
        }
        continue;
      }
      this.seen.add(record.dedupKey);
      if (this.seen.size > SIGNAL_SEEN_CAPACITY) {
        const oldest = this.seen.values().next();
        if (oldest.done !== true) {
          this.seen.delete(oldest.value);
        }
      }
      this.pending.push(record);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function parseDate(value: unknown, fallback: Date): Date {
  if (typeof value === 'string') {
    const at = new Date(value);
    if (!Number.isNaN(at.getTime())) {
      return at;
    }
  }
  return fallback;
}

/* ------------------------------------------------------------------ Slack Socket Mode */

export type SlackSocketLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
};

export type SlackSocketFactory = (url: string) => SlackSocketLike;

export type SlackSocketConsumerDeps = BufferedConsumerDeps & {
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly socketFactory?: SlackSocketFactory;
  readonly connectionsOpenUrl?: string;
};

type SocketRecord = SourceRecord;

function defaultSocketFactory(url: string): SlackSocketLike {
  const ctor = (globalThis as { WebSocket?: new (target: string) => SlackSocketLike }).WebSocket;
  if (ctor === undefined) {
    throw new Error('this runtime has no WebSocket implementation');
  }
  return new ctor(url);
}

/** Slack Socket Mode: acknowledges an envelope only after the bus has committed its event. */
export class SlackSocketConsumer extends BufferedSignalConsumer {
  readonly kind = 'slack-socket' as const;
  private readonly deps: SlackSocketConsumerDeps;
  private readonly inbox = new PushInbox<SocketRecord>();
  private socket: SlackSocketLike | null = null;
  private reconnectAttempts = 0;
  private notBefore = 0;

  constructor(deps: SlackSocketConsumerDeps) {
    super(deps);
    this.deps = deps;
  }

  protected async fetchRecords(): Promise<Result<readonly SourceRecord[]>> {
    if (this.socket === null) {
      const connected = await this.connect();
      if (!connected.ok) {
        return connected;
      }
    }
    return ok(this.inbox.drain(SIGNAL_MAX_PENDING));
  }

  protected shutdown(): Promise<Result<void>> {
    this.socket?.close();
    this.socket = null;
    this.inbox.releaseWaiters();
    return Promise.resolve(ok(undefined));
  }

  private async connect(): Promise<Result<void>> {
    const nowMs = this.clock.now().getTime();
    if (nowMs < this.notBefore) {
      return this.failure('unavailable', 'Slack Socket Mode is waiting to reconnect');
    }
    const token = await this.deps.secrets.get(SLACK_APP_TOKEN_SECRET);
    if (!token.ok || token.value === null) {
      return this.failure('unavailable', 'The Slack app token is not in the keychain');
    }
    let url: string;
    try {
      const response = await this.deps.fetchFn(
        this.deps.connectionsOpenUrl ?? SLACK_CONNECTIONS_OPEN_URL,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token.value.reveal()}` },
          signal: AbortSignal.timeout(SIGNAL_HTTP_TIMEOUT_MS),
        },
      );
      const json = asRecord(await response.json());
      const opened = json === null ? undefined : text(json['url']);
      if (json?.['ok'] !== true || opened === undefined) {
        throw new Error(`apps.connections.open failed: ${text(json?.['error']) ?? 'no url'}`);
      }
      url = opened;
    } catch (cause) {
      this.scheduleReconnect();
      return this.failure('unavailable', 'Slack Socket Mode could not open a connection', cause);
    }
    try {
      const socket = (this.deps.socketFactory ?? defaultSocketFactory)(url);
      socket.addEventListener('message', (event) => {
        void this.onMessage(socket, event.data);
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) {
          this.socket = null;
          this.scheduleReconnect();
        }
      });
      socket.addEventListener('error', () => {
        this.log('warn', 'slack socket error');
      });
      this.socket = socket;
      return ok(undefined);
    } catch (cause) {
      this.scheduleReconnect();
      return this.failure('unavailable', 'Slack Socket Mode could not start the socket', cause);
    }
  }

  private scheduleReconnect(): void {
    const index = Math.min(this.reconnectAttempts, SIGNAL_RECONNECT_BACKOFF_MS.length - 1);
    this.notBefore = this.clock.now().getTime() + (SIGNAL_RECONNECT_BACKOFF_MS[index] ?? 16_000);
    this.reconnectAttempts += 1;
  }

  private async onMessage(socket: SlackSocketLike, data: unknown): Promise<void> {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = typeof data === 'string' ? asRecord(JSON.parse(data)) : null;
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      return;
    }
    const kind = text(parsed['type']);
    if (kind === 'hello') {
      this.reconnectAttempts = 0;
      return;
    }
    if (kind === 'disconnect') {
      if (this.socket === socket) {
        this.socket = null;
      }
      socket.close();
      this.scheduleReconnect();
      return;
    }
    const envelopeId = text(parsed['envelope_id']);
    const acknowledge = (): Promise<Result<void>> => {
      if (envelopeId !== undefined) {
        socket.send(JSON.stringify({ envelope_id: envelopeId }));
      }
      return Promise.resolve(ok(undefined));
    };
    const body = asRecord(parsed['payload']);
    const event = asRecord(body?.['event']);
    const eventId = text(body?.['event_id']);
    if (kind !== 'events_api' || body === null || event === null || eventId === undefined) {
      await acknowledge();
      return;
    }
    await this.inbox.waitForRoom();
    const channel = text(event['channel']) ?? 'unknown';
    const threadTs = text(event['thread_ts']) ?? text(event['ts']) ?? 'root';
    const now = this.clock.now();
    const eventTime = body['event_time'];
    const occurredAt = typeof eventTime === 'number' ? new Date(eventTime * 1000) : now;
    const partition = 'socket';
    this.inbox.push({
      dedupKey: eventId,
      partition,
      offset: this.nextOffset(partition),
      onCommit: acknowledge,
      envelope: buildSignalEnvelope({
        connectorId: this.connectorId,
        connectorKind: 'slack-socket',
        externalEventId: eventId,
        externalEntityId: `${channel}:${threadTs}`,
        topicOrChannel: channel,
        eventType: `slack.${text(event['type']) ?? 'event'}`,
        senderIsBot: text(event['bot_id']) !== undefined,
        occurredAt,
        receivedAt: now,
        payload: event,
      }),
    });
  }
}

/* ------------------------------------------------------------------ polling feeds */

export type CursorStore = {
  load(): Promise<string | null>;
  save(cursor: string): Promise<void>;
};

export type FeedItem = {
  readonly id: string;
  readonly updatedAt: string;
  readonly eventType: string;
  readonly severity?: string;
  readonly serviceTag?: string;
  readonly raw: unknown;
};

export type FeedConsumerDeps = BufferedConsumerDeps & {
  readonly fetchFn: typeof fetch;
  readonly secrets?: SecretStore;
  readonly cursorStore?: CursorStore;
  readonly url?: string;
};

type FeedCursor = { readonly ms: number; readonly id: string };

function feedCursorKey(item: FeedItem): string {
  return `${Date.parse(item.updatedAt)}|${item.id}`;
}

function parseFeedCursor(raw: string | null): FeedCursor | null {
  if (raw === null || raw === '') {
    return null;
  }
  const pipe = raw.lastIndexOf('|');
  if (pipe <= 0) {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : { ms, id: '' };
  }
  const ms = Number(raw.slice(0, pipe));
  const id = raw.slice(pipe + 1);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return { ms, id };
}

function isAfterFeedCursor(item: FeedItem, bound: FeedCursor | null): boolean {
  if (bound === null) {
    return true;
  }
  const ms = Date.parse(item.updatedAt);
  if (Number.isNaN(ms)) {
    return false;
  }
  if (ms > bound.ms) {
    return true;
  }
  if (ms < bound.ms) {
    return false;
  }
  return item.id > bound.id;
}

export function memoryCursorStore(initial: string | null = null): CursorStore {
  let cursor = initial;
  return {
    load: () => Promise.resolve(cursor),
    save: (value) => {
      cursor = value;
      return Promise.resolve();
    },
  };
}

/** Validates a configured feed URL: `https:` anywhere, `http:` on loopback only, no credentials. */
export function validateFeedUrl(raw: string): Result<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return err(appError('validation_failed', 'The feed url is not a valid url'));
  }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    return err(appError('validation_failed', 'The feed url must use https or loopback http'));
  }
  if (url.username !== '' || url.password !== '') {
    return err(appError('validation_failed', 'The feed url must not carry credentials'));
  }
  return ok(url);
}

/**
 * Polls one JSON feed, ordering by update time then id and keeping an `updated_at` cursor that
 * advances only when the bus commits an item.
 */
abstract class FeedConsumer extends BufferedSignalConsumer {
  protected readonly feed: FeedConsumerDeps;
  private readonly cursorStore: CursorStore;
  private cursor: string | null | undefined;
  private fetchedThrough: FeedCursor | null = null;

  protected constructor(deps: FeedConsumerDeps) {
    super(deps);
    this.feed = deps;
    this.cursorStore = deps.cursorStore ?? memoryCursorStore();
  }

  protected abstract readonly partition: string;
  protected abstract readonly topic: string;
  protected abstract feedUrl(): Result<URL>;
  protected abstract authHeaders(): Promise<Result<Record<string, string>>>;
  protected abstract parseItems(json: unknown): readonly FeedItem[];

  protected shutdown(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  protected async fetchRecords(input: FetchInput): Promise<Result<readonly SourceRecord[]>> {
    if (this.cursor === undefined) {
      this.cursor = await this.cursorStore.load();
    }
    const url = this.feedUrl();
    if (!url.ok) {
      return url;
    }
    const headers = await this.authHeaders();
    if (!headers.ok) {
      return headers;
    }
    let json: unknown;
    try {
      const response = await this.feed.fetchFn(url.value.href, {
        method: 'GET',
        headers: { accept: 'application/json', ...headers.value },
        signal: AbortSignal.timeout(SIGNAL_HTTP_TIMEOUT_MS),
      });
      if (response.status === 429) {
        return this.failure('rate_limited', 'The feed asked to slow down');
      }
      if (!response.ok) {
        return this.failure('external_failed', `The feed answered with status ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > SIGNAL_HTTP_MAX_RESPONSE_BYTES) {
        return this.failure('external_failed', 'The feed response is too large');
      }
      json = JSON.parse(new TextDecoder().decode(bytes));
    } catch (cause) {
      return this.failure('unavailable', 'The feed could not be read', cause);
    }
    const lowerBound =
      this.fetchedThrough ??
      parseFeedCursor(this.cursor === undefined ? null : (this.cursor ?? null));
    const fresh = this.parseItems(json)
      .filter((item) => isAfterFeedCursor(item, lowerBound))
      .sort((a, b) =>
        a.updatedAt < b.updatedAt
          ? -1
          : a.updatedAt > b.updatedAt
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      )
      .slice(0, input.maxItems);
    const now = this.clock.now();
    const records = fresh.map((item): SourceRecord => {
      const externalEventId = `${item.id}:${item.updatedAt}`;
      return {
        dedupKey: externalEventId,
        partition: this.partition,
        offset: this.nextOffset(this.partition),
        onCommit: async () => {
          await this.cursorStore.save(feedCursorKey(item));
          return ok(undefined);
        },
        envelope: buildSignalEnvelope({
          connectorId: this.connectorId,
          connectorKind: this.kind,
          externalEventId,
          externalEntityId: item.id,
          topicOrChannel: this.topic,
          eventType: item.eventType,
          ...(item.severity === undefined ? {} : { severity: item.severity }),
          ...(item.serviceTag === undefined ? {} : { serviceTag: item.serviceTag }),
          occurredAt: parseDate(item.updatedAt, now),
          receivedAt: now,
          payload: item.raw,
        }),
      };
    });
    const last = fresh.at(-1);
    if (last !== undefined) {
      const ms = Date.parse(last.updatedAt);
      this.fetchedThrough = Number.isNaN(ms) ? null : { ms, id: last.id };
    }
    return ok(records);
  }
}

async function bearerFromSecret(
  secrets: SecretStore | undefined,
  name: string,
  format: (key: string) => string,
): Promise<Result<Record<string, string>>> {
  const secret = secrets === undefined ? null : await secrets.get(name);
  if (secret === null) {
    return err(appError('unavailable', `The credential ${name} is not in the keychain`));
  }
  if (!secret.ok || secret.value === null) {
    return err(appError('unavailable', `The credential ${name} is not in the keychain`));
  }
  return ok({ authorization: format(secret.value.reveal()) });
}

function eventTypeOf(record: Record<string, unknown>, fallback: string): string {
  return text(record['event_type']) ?? fallback;
}

export class IncidentIoConsumer extends FeedConsumer {
  readonly kind = 'incident-io' as const;
  protected readonly partition = 'incidents';
  protected readonly topic = 'incident-io';

  constructor(deps: FeedConsumerDeps) {
    super(deps);
  }

  protected feedUrl(): Result<URL> {
    return validateFeedUrl(this.feed.url ?? INCIDENT_IO_INCIDENTS_URL);
  }

  protected authHeaders(): Promise<Result<Record<string, string>>> {
    return bearerFromSecret(
      this.feed.secrets,
      INCIDENT_IO_API_KEY_SECRET,
      (key) => `Bearer ${key}`,
    );
  }

  protected parseItems(json: unknown): readonly FeedItem[] {
    const incidents = asRecord(json)?.['incidents'];
    if (!Array.isArray(incidents)) {
      return [];
    }
    const items: FeedItem[] = [];
    for (const entry of incidents) {
      const record = asRecord(entry);
      const id = text(record?.['id']);
      const updatedAt = text(record?.['updated_at']);
      if (record === null || id === undefined || updatedAt === undefined) {
        continue;
      }
      const severity = text(asRecord(record['severity'])?.['name']) ?? text(record['severity']);
      items.push({
        id,
        updatedAt,
        eventType: eventTypeOf(record, 'incident.updated'),
        ...(severity === undefined ? {} : { severity }),
        raw: record,
      });
    }
    return items;
  }
}

export class PagerDutyConsumer extends FeedConsumer {
  readonly kind = 'pagerduty' as const;
  protected readonly partition = 'incidents';
  protected readonly topic = 'pagerduty';

  constructor(deps: FeedConsumerDeps) {
    super(deps);
  }

  protected feedUrl(): Result<URL> {
    return validateFeedUrl(this.feed.url ?? PAGERDUTY_INCIDENTS_URL);
  }

  protected authHeaders(): Promise<Result<Record<string, string>>> {
    return bearerFromSecret(
      this.feed.secrets,
      PAGERDUTY_API_KEY_SECRET,
      (key) => `Token token=${key}`,
    );
  }

  protected parseItems(json: unknown): readonly FeedItem[] {
    const incidents = asRecord(json)?.['incidents'];
    if (!Array.isArray(incidents)) {
      return [];
    }
    const items: FeedItem[] = [];
    for (const entry of incidents) {
      const record = asRecord(entry);
      const id = text(record?.['id']);
      const updatedAt = text(record?.['last_status_change_at']) ?? text(record?.['updated_at']);
      if (record === null || id === undefined || updatedAt === undefined) {
        continue;
      }
      const severity = text(record['urgency']);
      const serviceTag = text(asRecord(record['service'])?.['summary']);
      items.push({
        id,
        updatedAt,
        eventType: eventTypeOf(record, 'incident.updated'),
        ...(severity === undefined ? {} : { severity }),
        ...(serviceTag === undefined ? {} : { serviceTag }),
        raw: record,
      });
    }
    return items;
  }
}

export type AlertmanagerConsumerDeps = Omit<FeedConsumerDeps, 'url' | 'secrets'> & {
  readonly url: string;
};

export class AlertmanagerConsumer extends FeedConsumer {
  readonly kind = 'alertmanager' as const;
  protected readonly partition = 'alerts';
  protected readonly topic = 'alertmanager';
  private readonly alertsUrl: string;

  constructor(deps: AlertmanagerConsumerDeps) {
    super(deps);
    this.alertsUrl = deps.url;
  }

  protected feedUrl(): Result<URL> {
    return validateFeedUrl(this.alertsUrl);
  }

  protected authHeaders(): Promise<Result<Record<string, string>>> {
    return Promise.resolve(ok({}));
  }

  protected parseItems(json: unknown): readonly FeedItem[] {
    if (!Array.isArray(json)) {
      return [];
    }
    const items: FeedItem[] = [];
    for (const entry of json) {
      const record = asRecord(entry);
      const id = text(record?.['fingerprint']);
      const updatedAt = text(record?.['updatedAt']) ?? text(record?.['startsAt']);
      if (record === null || id === undefined || updatedAt === undefined) {
        continue;
      }
      const labels = asRecord(record['labels']);
      const state = text(asRecord(record['status'])?.['state']) ?? 'active';
      const severity = text(labels?.['severity']);
      const serviceTag = text(labels?.['service']);
      items.push({
        id,
        updatedAt,
        eventType: `alert.${state}`,
        ...(severity === undefined ? {} : { severity }),
        ...(serviceTag === undefined ? {} : { serviceTag }),
        raw: record,
      });
    }
    return items;
  }
}
