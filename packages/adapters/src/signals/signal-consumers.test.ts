// SPDX-License-Identifier: Apache-2.0
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SignalConsumerPort } from '@ambrosio/app-platform';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';

import { SlackDeepLinkBuilder } from '../slack/deep-link';
import {
  SLACK_BOT_TOKEN_SECRET,
  SlackWebClient,
  type SlackWebClientDeps,
} from '../slack/slack-client';
import {
  CapturingLogger,
  FakeHttp,
  jsonResponse,
  memorySecrets,
} from '../tickets/testing/ticket-test-kit';

import {
  KafkaConsumer,
  NatsJetStreamConsumer,
  readKafkaConsumerHealth,
  readNatsConsumerHealth,
  validateKafkaTopics,
  type NatsMessageLike,
} from './kafka-and-nats-consumers';
import { GitCiConsumer, LocalJsonlConsumer } from './local-and-git-ci-consumers';
import {
  AlertmanagerConsumer,
  IncidentIoConsumer,
  PagerDutyConsumer,
  SlackSocketConsumer,
  memoryCursorStore,
  type SlackSocketLike,
} from './slack-and-incident-consumers';

const BOT_TOKEN = 'xoxb-0000000000-0000000000-FAKEFAKEFAKEFAKEFAKE0000';
const APP_TOKEN = 'xapp-1-A0EXAMPLE1-0000000000-fakefakefakefakefakefakefake0000';
const API_KEY = 'fake_api_key_for_tests_0000000000000000';
const START = new Date('2026-01-15T12:00:00.000Z');

function mutableClock(): Clock & { advance(ms: number): void } {
  let now = START.getTime();
  return {
    now: () => new Date(now),
    advance: (ms) => {
      now += ms;
    },
  };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`unexpected failure: ${result.error.code} ${result.error.message}`);
  }
  return result.value;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

/* ------------------------------------------------------------------ Slack delivery */

describe('SlackDeepLinkBuilder', () => {
  const builder = new SlackDeepLinkBuilder('T0EXAMPLE1');

  it('builds the app link for a channel and for a direct message', () => {
    expect(builder.build({ type: 'channel', to: 'C0EXAMPLE1' })).toBe(
      'slack://channel?team=T0EXAMPLE1&id=C0EXAMPLE1',
    );
    expect(builder.build({ type: 'dm', to: 'U0EXAMPLE1' })).toBe(
      'slack://user?team=T0EXAMPLE1&id=U0EXAMPLE1',
    );
  });

  it('builds the web link from the team and destination ids', () => {
    expect(builder.buildWeb({ type: 'channel', to: 'C0EXAMPLE1' })).toBe(
      'https://app.slack.com/client/T0EXAMPLE1/C0EXAMPLE1',
    );
  });

  it('returns validation_failed for a malformed destination id', () => {
    const built = builder.tryBuild({ type: 'channel', to: 'not-an-id' });
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.error.code).toBe('validation_failed');
    }
  });

  it('refuses a malformed team id at construction', () => {
    expect(() => new SlackDeepLinkBuilder('team')).toThrow();
  });
});

function slackFixture(options: { token?: string | null } = {}): {
  readonly client: SlackWebClient;
  readonly http: FakeHttp;
  readonly logger: CapturingLogger;
} {
  const fake = new FakeHttp();
  const logger = new CapturingLogger();
  const token = options.token === undefined ? BOT_TOKEN : options.token;
  const deps: SlackWebClientDeps = {
    workspaceSlug: 'acme-core',
    secrets: memorySecrets(token === null ? {} : { [SLACK_BOT_TOKEN_SECRET]: token }),
    fetchFn: fake.fetchFn,
    clock: mutableClock(),
    logger,
    deepLinks: new SlackDeepLinkBuilder('T0EXAMPLE1'),
  };
  return { client: new SlackWebClient(deps), http: fake, logger };
}

describe('SlackWebClient', () => {
  const channel = { type: 'channel', to: 'C0EXAMPLE1' } as const;

  it('sends exactly the channel and text, omitting null blocks', async () => {
    const { client, http: fake } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', { ok: true, ts: '1700000000.000100' });
    fake.json('GET', '/api/chat.getPermalink', { ok: true, permalink: 'https://example.test/p' });
    await client.post({ destination: channel, text: '  keep   spacing ', blocks: null }, 'key-1');
    const post = fake.callsTo('POST', '/api/chat.postMessage')[0];
    expect(post?.body).toEqual({ channel: 'C0EXAMPLE1', text: '  keep   spacing ' });
    expect(post?.headers['authorization']).toBe(`Bearer ${BOT_TOKEN}`);
  });

  it('includes blocks unchanged and sets thread_ts for a thread destination', async () => {
    const { client, http: fake } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', { ok: true, ts: '1700000000.000100' });
    fake.json('GET', '/api/chat.getPermalink', { ok: true, permalink: 'https://example.test/p' });
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'hello' } }];
    await client.post(
      {
        destination: { type: 'thread', to: 'C0EXAMPLE1', threadTs: '1699999999.000200' },
        text: 'hi',
        blocks,
      },
      'key-2',
    );
    expect(fake.callsTo('POST', '/api/chat.postMessage')[0]?.body).toEqual({
      channel: 'C0EXAMPLE1',
      text: 'hi',
      blocks,
      thread_ts: '1699999999.000200',
    });
  });

  it('confirms with the timestamp and the permalink Slack returns', async () => {
    const { client, http: fake } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', {
      ok: true,
      ts: '1700000000.000100',
      channel: 'C0EXAMPLE1',
    });
    fake.json('GET', '/api/chat.getPermalink', { ok: true, permalink: 'https://example.test/p/1' });
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-3');
    expect(outcome).toEqual({
      kind: 'confirmed',
      ts: '1700000000.000100',
      permalink: 'https://example.test/p/1',
    });
  });

  it('falls back to the deep link when the permalink lookup fails and never posts twice', async () => {
    const { client, http: fake } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', { ok: true, ts: '1700000000.000100' });
    fake.json('GET', '/api/chat.getPermalink', { ok: false, error: 'message_not_found' });
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-4');
    expect(outcome).toEqual({
      kind: 'confirmed',
      ts: '1700000000.000100',
      permalink: 'slack://channel?team=T0EXAMPLE1&id=C0EXAMPLE1',
    });
    expect(fake.callsTo('POST', '/api/chat.postMessage')).toHaveLength(1);
  });

  it('rejects before any side effect when Slack answers ok false', async () => {
    const { client, http: fake, logger } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', { ok: false, error: 'channel_not_found' });
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-5');
    expect(outcome).toEqual({ kind: 'rejected', statusCode: 200, beforeSideEffect: true });
    expect(logger.lines.join('\n')).toContain('channel_not_found');
  });

  it('rejects a rate limited post and logs the retry hint', async () => {
    const { client, http: fake, logger } = slackFixture();
    fake.on('POST', '/api/chat.postMessage', () =>
      jsonResponse(429, { ok: false }, { 'retry-after': '30' }),
    );
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-6');
    expect(outcome).toEqual({ kind: 'rejected', statusCode: 429, beforeSideEffect: true });
    expect(logger.lines.join('\n')).toContain('30');
  });

  it('reports an indeterminate sent post after a timeout and does not retry', async () => {
    const { client, http: fake } = slackFixture();
    fake.on('POST', '/api/chat.postMessage', () =>
      Object.assign(new Error('the operation timed out'), { name: 'TimeoutError' }),
    );
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-7');
    expect(outcome).toEqual({ kind: 'indeterminate', sent: true });
    expect(fake.callsTo('POST', '/api/chat.postMessage')).toHaveLength(1);
  });

  it('reports a not-sent indeterminate outcome when the connection is refused', async () => {
    const { client, http: fake } = slackFixture();
    fake.on('POST', '/api/chat.postMessage', () =>
      Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-8');
    expect(outcome).toEqual({ kind: 'indeterminate', sent: false });
  });

  it('reports an indeterminate sent post when the response body is unreadable', async () => {
    const { client, http: fake } = slackFixture();
    fake.on('POST', '/api/chat.postMessage', () => new Response('not json', { status: 200 }));
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-9');
    expect(outcome).toEqual({ kind: 'indeterminate', sent: true });
  });

  it('rejects without a request when the bot token is missing and names only the key', async () => {
    const { client, http: fake, logger } = slackFixture({ token: null });
    const outcome = await client.post({ destination: channel, text: 'hi', blocks: null }, 'key-10');
    expect(outcome).toEqual({ kind: 'rejected', statusCode: 0, beforeSideEffect: true });
    expect(fake.calls).toHaveLength(0);
    const logged = logger.lines.join('\n');
    expect(logged).toContain('unavailable');
    expect(logged).toContain('com.ambrosio.ws.acme-core.slack.bot.token');
  });

  it('keeps the bot token out of every log line', async () => {
    const { client, http: fake, logger } = slackFixture();
    fake.json('POST', '/api/chat.postMessage', { ok: false, error: `bad ${BOT_TOKEN}` });
    await client.post({ destination: channel, text: 'hi', blocks: null }, `key-${BOT_TOKEN}`);
    expect(logger.lines.length).toBeGreaterThan(0);
    expect(logger.lines.join('\n')).not.toContain(BOT_TOKEN);
  });
});

/* ------------------------------------------------------------------ consumer parity */

type EventSpec = { readonly eventId: string; readonly entity: string; readonly type: string };

type Harness = {
  readonly consumer: SignalConsumerPort;
  prepare(): Promise<void>;
  emit(events: readonly EventSpec[]): Promise<void>;
  externalIdFor(eventId: string): string;
};

function eventTime(eventId: string, seen: Map<string, number>): string {
  const index = seen.get(eventId) ?? seen.size + 1;
  seen.set(eventId, index);
  return `2026-01-15T12:00:${String(index).padStart(2, '0')}.000Z`;
}

function slackHarness(): Harness {
  const fake = new FakeHttp();
  fake.json('POST', '/api/apps.connections.open', {
    ok: true,
    url: 'wss://socket.example.test/link',
  });
  const listeners: ((event: { data: unknown }) => void)[] = [];
  const socket: SlackSocketLike = {
    send: () => undefined,
    close: () => undefined,
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === 'message') {
        listeners.push(listener);
      }
    },
  };
  const consumer = new SlackSocketConsumer({
    connectorId: 'slack-main',
    clock: mutableClock(),
    logger: new CapturingLogger(),
    secrets: memorySecrets({ 'slack.app.token': APP_TOKEN }),
    fetchFn: fake.fetchFn,
    socketFactory: () => socket,
  });
  return {
    consumer,
    prepare: async () => {
      await consumer.poll({ maxItems: 1 });
    },
    emit: async (events) => {
      for (const event of events) {
        const data = JSON.stringify({
          type: 'events_api',
          envelope_id: `env-${event.eventId}`,
          payload: {
            event_id: event.eventId,
            event_time: 1_768_478_400,
            event: { type: 'message', channel: 'C0EXAMPLE1', ts: event.entity, text: event.type },
          },
        });
        for (const listener of listeners) {
          listener({ data });
        }
      }
      await tick();
    },
    externalIdFor: (eventId) => eventId,
  };
}

function feedHarness(kind: 'incident-io' | 'pagerduty' | 'alertmanager'): Harness {
  const fake = new FakeHttp();
  const items: Record<string, unknown>[] = [];
  const times = new Map<string, number>();
  const common = {
    connectorId: `${kind}-main`,
    clock: mutableClock(),
    logger: new CapturingLogger(),
    fetchFn: fake.fetchFn,
  };
  let consumer: SignalConsumerPort;
  if (kind === 'incident-io') {
    fake.on('GET', '/v2/incidents', () => jsonResponse(200, { incidents: items }));
    consumer = new IncidentIoConsumer({
      ...common,
      secrets: memorySecrets({ 'incidentio.api.key': API_KEY }),
    });
  } else if (kind === 'pagerduty') {
    fake.on('GET', '/incidents', () => jsonResponse(200, { incidents: items }));
    consumer = new PagerDutyConsumer({
      ...common,
      secrets: memorySecrets({ 'pagerduty.api.key': API_KEY }),
    });
  } else {
    fake.on('GET', '/api/v2/alerts', () => jsonResponse(200, items));
    consumer = new AlertmanagerConsumer({ ...common, url: 'http://127.0.0.1:9093/api/v2/alerts' });
  }
  return {
    consumer,
    prepare: () => Promise.resolve(),
    emit: (events) => {
      for (const event of events) {
        const at = eventTime(event.eventId, times);
        items.push(
          kind === 'alertmanager'
            ? {
                fingerprint: event.entity,
                updatedAt: at,
                status: { state: 'active' },
                labels: { severity: 'critical' },
              }
            : kind === 'pagerduty'
              ? {
                  id: event.entity,
                  last_status_change_at: at,
                  event_type: event.type,
                  urgency: 'high',
                }
              : {
                  id: event.entity,
                  updated_at: at,
                  event_type: event.type,
                  severity: { name: 'major' },
                },
        );
      }
      return Promise.resolve();
    },
    externalIdFor: (eventId) => {
      const entityIndex = times.get(eventId);
      const entity = items.find((item) => {
        const stamp = (item['updated_at'] ??
          item['updatedAt'] ??
          item['last_status_change_at']) as string;
        return stamp.endsWith(`:${String(entityIndex).padStart(2, '0')}.000Z`);
      });
      const id = (entity?.['id'] ?? entity?.['fingerprint']) as string;
      const stamp = (entity?.['updated_at'] ??
        entity?.['updatedAt'] ??
        entity?.['last_status_change_at']) as string;
      return `${id}:${stamp}`;
    },
  };
}

function kafkaHarness(): Harness & { commits: unknown[][]; runArgs: Record<string, unknown>[] } {
  let eachMessage:
    ((input: { topic: string; partition: number; message: unknown }) => Promise<void>) | null =
    null;
  const commits: unknown[][] = [];
  const runArgs: Record<string, unknown>[] = [];
  let offset = 100;
  class Kafka {
    consumer(): unknown {
      return {
        connect: () => Promise.resolve(),
        subscribe: () => Promise.resolve(),
        run: (args: { eachMessage: NonNullable<typeof eachMessage> } & Record<string, unknown>) => {
          runArgs.push(args);
          eachMessage = args.eachMessage;
          return Promise.resolve();
        },
        commitOffsets: (offsets: unknown[]) => {
          commits.push(offsets);
          return Promise.resolve();
        },
        disconnect: () => Promise.resolve(),
      };
    }
  }
  const consumer = new KafkaConsumer({
    connectorId: 'kafka-main',
    clock: mutableClock(),
    logger: new CapturingLogger(),
    secrets: memorySecrets({}),
    brokers: ['127.0.0.1:9092'],
    topics: ['ops.alerts'],
    groupId: 'ambrosio',
    loadModule: () => Promise.resolve({ Kafka }),
  });
  return {
    consumer,
    commits,
    runArgs,
    prepare: async () => {
      await consumer.poll({ maxItems: 1 });
    },
    emit: async (events) => {
      for (const event of events) {
        offset += 1;
        await eachMessage?.({
          topic: 'ops.alerts',
          partition: 0,
          message: {
            offset: String(offset),
            key: new TextEncoder().encode(event.entity),
            value: new TextEncoder().encode(JSON.stringify({ type: event.type })),
            headers: { 'event-id': event.eventId, 'event-type': event.type },
          },
        });
      }
    },
    externalIdFor: (eventId) => eventId,
  };
}

function natsHarness(): Harness & { acks: number[]; naks: number[] } {
  const queue: NatsMessageLike[] = [];
  const acks: number[] = [];
  const naks: number[] = [];
  let seq = 0;
  const module = {
    credsAuthenticator: (bytes: Uint8Array) => bytes,
    connect: () =>
      Promise.resolve({
        jetstream: () => ({
          consumers: {
            get: () =>
              Promise.resolve({
                fetch: () => {
                  const batch = queue.splice(0, queue.length);
                  return Promise.resolve({
                    async *[Symbol.asyncIterator](): AsyncGenerator<NatsMessageLike> {
                      await Promise.resolve();
                      for (const message of batch) {
                        yield message;
                      }
                    },
                  });
                },
              }),
          },
        }),
        drain: () => Promise.resolve(),
      }),
  };
  const consumer = new NatsJetStreamConsumer({
    connectorId: 'nats-main',
    clock: mutableClock(),
    logger: new CapturingLogger(),
    secrets: memorySecrets({ 'nats.credentials': 'fake credentials content' }),
    servers: ['nats://127.0.0.1:4222'],
    stream: 'OPS',
    durable: 'ambrosio',
    loadModule: () => Promise.resolve(module),
  });
  return {
    consumer,
    acks,
    naks,
    prepare: async () => {
      await consumer.poll({ maxItems: 1 });
    },
    emit: (events) => {
      for (const event of events) {
        seq += 1;
        const current = seq;
        queue.push({
          subject: `ops.${event.entity}`,
          seq: current,
          data: new TextEncoder().encode(JSON.stringify({ type: event.type })),
          headers: { get: (name: string) => (name === 'Nats-Msg-Id' ? event.eventId : '') },
          ack: () => {
            acks.push(current);
          },
          nak: () => {
            naks.push(current);
          },
          term: () => undefined,
        });
      }
      return Promise.resolve();
    },
    externalIdFor: (eventId) => eventId,
  };
}

async function localHarness(): Promise<Harness & { dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-signals-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const signalsDir = path.join(dir, 'signals');
  await mkdir(signalsDir);
  const consumer = new LocalJsonlConsumer({
    connectorId: 'local-main',
    clock: mutableClock(),
    logger: new CapturingLogger(),
    signalsDir,
    startedAt: new Date(0),
  });
  return {
    consumer,
    dir: signalsDir,
    prepare: () => Promise.resolve(),
    emit: async (events) => {
      const lines = events.map((event) =>
        JSON.stringify({
          externalEventId: event.eventId,
          externalEntityId: event.entity,
          topicOrChannel: 'replay',
          eventType: event.type,
          payload: { type: event.type },
        }),
      );
      await appendFile(path.join(signalsDir, 'replay.jsonl'), `${lines.join('\n')}\n`);
    },
    externalIdFor: (eventId) => eventId,
  };
}

const harnessFactories: readonly (readonly [string, () => Harness | Promise<Harness>])[] = [
  ['slack-socket', slackHarness],
  ['incident-io', () => feedHarness('incident-io')],
  ['pagerduty', () => feedHarness('pagerduty')],
  ['alertmanager', () => feedHarness('alertmanager')],
  ['kafka', kafkaHarness],
  ['nats-jetstream', natsHarness],
  ['local-replay-jsonl', localHarness],
];

describe.each(harnessFactories)('%s consumer parity', (_name, factory) => {
  const lifecycle = ['incident.created', 'severity.escalated', 'incident.resolved'];

  it('delivers a duplicated source event once', async () => {
    const harness = await factory();
    await harness.prepare();
    await harness.emit([
      { eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' },
      { eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' },
    ]);
    const batch = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    expect(batch.items).toHaveLength(1);
  });

  it('keeps items uncommitted and redelivers them until the offset is committed', async () => {
    const harness = await factory();
    await harness.prepare();
    await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
    const first = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    const second = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    expect(second.items.map((item) => item.offset)).toEqual(first.items.map((item) => item.offset));
    const item = first.items[0];
    expect(item).toBeDefined();
    unwrap(
      await harness.consumer.commit({
        partition: item?.partition ?? '',
        offset: item?.offset ?? 0n,
      }),
    );
    const third = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    expect(third.items).toHaveLength(0);
  });

  it('does not deliver a committed event again when the source repeats it', async () => {
    const harness = await factory();
    await harness.prepare();
    await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
    const first = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    const item = first.items[0];
    unwrap(
      await harness.consumer.commit({
        partition: item?.partition ?? '',
        offset: item?.offset ?? 0n,
      }),
    );
    await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
    const again = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    expect(again.items).toHaveLength(0);
  });

  it('preserves partition order for created, escalated and resolved events', async () => {
    const harness = await factory();
    await harness.prepare();
    await harness.emit(
      lifecycle.map((type, index) => ({ eventId: `evt-${index + 1}`, entity: 'INC-1', type })),
    );
    const batch = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    const ids = batch.items.map(
      (item) => (item.envelope as { externalEventId: string }).externalEventId,
    );
    expect(ids).toEqual(['evt-1', 'evt-2', 'evt-3'].map((id) => harness.externalIdFor(id)));
    const offsets = batch.items.map((item) => item.offset);
    expect([...offsets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(offsets);
  });

  it('produces an envelope that carries the connector and the live lane', async () => {
    const harness = await factory();
    await harness.prepare();
    await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
    const batch = unwrap(await harness.consumer.poll({ maxItems: 10 }));
    const envelope = batch.items[0]?.envelope as {
      connectorId: string;
      lane: string;
      connectorKind: string;
    };
    expect(envelope.connectorId).toBe(harness.consumer.connectorId);
    expect(envelope.connectorKind).toBe(harness.consumer.kind);
    expect(envelope.lane).toBe('live');
  });

  it('refuses to poll after it is closed', async () => {
    const harness = await factory();
    await harness.prepare();
    unwrap(await harness.consumer.close());
    const polled = await harness.consumer.poll({ maxItems: 10 });
    expect(polled.ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ Slack Socket Mode */

describe('SlackSocketConsumer', () => {
  function build(): {
    consumer: SlackSocketConsumer;
    fake: FakeHttp;
    sent: string[];
    fire(type: 'message', data: unknown): void;
    fireClose(): void;
    clock: ReturnType<typeof mutableClock>;
    opened: string[];
  } {
    const fake = new FakeHttp();
    fake.json('POST', '/api/apps.connections.open', {
      ok: true,
      url: 'wss://socket.example.test/link',
    });
    const sent: string[] = [];
    const opened: string[] = [];
    const messageListeners: ((event: { data: unknown }) => void)[] = [];
    const closeListeners: (() => void)[] = [];
    const clock = mutableClock();
    const consumer = new SlackSocketConsumer({
      connectorId: 'slack-main',
      clock,
      logger: new CapturingLogger(),
      secrets: memorySecrets({ 'slack.app.token': APP_TOKEN }),
      fetchFn: fake.fetchFn,
      socketFactory: (url) => {
        opened.push(url);
        return {
          send: (data: string) => {
            sent.push(data);
          },
          close: () => undefined,
          addEventListener: (type: string, listener: unknown) => {
            if (type === 'message') {
              messageListeners.push(listener as (event: { data: unknown }) => void);
            } else if (type === 'close') {
              closeListeners.push(listener as () => void);
            }
          },
        };
      },
    });
    return {
      consumer,
      fake,
      sent,
      opened,
      clock,
      fire: (_type, data) => {
        for (const listener of messageListeners) {
          listener({ data: JSON.stringify(data) });
        }
      },
      fireClose: () => {
        for (const listener of closeListeners) {
          listener();
        }
      },
    };
  }

  const eventsApi = {
    type: 'events_api',
    envelope_id: 'envelope-1',
    payload: {
      event_id: 'Ev0EXAMPLE1',
      event: {
        type: 'message',
        channel: 'C0EXAMPLE1',
        ts: '1700000000.000100',
        thread_ts: '1699999999.000100',
      },
    },
  };

  it('opens the connection with the app token and acknowledges only after the commit', async () => {
    const rig = build();
    await rig.consumer.poll({ maxItems: 5 });
    expect(
      rig.fake.callsTo('POST', '/api/apps.connections.open')[0]?.headers['authorization'],
    ).toBe(`Bearer ${APP_TOKEN}`);
    expect(rig.opened).toEqual(['wss://socket.example.test/link']);
    rig.fire('message', eventsApi);
    await tick();
    const batch = unwrap(await rig.consumer.poll({ maxItems: 5 }));
    expect(batch.items).toHaveLength(1);
    expect(rig.sent).toHaveLength(0);
    const item = batch.items[0];
    unwrap(
      await rig.consumer.commit({ partition: item?.partition ?? '', offset: item?.offset ?? 0n }),
    );
    expect(rig.sent).toEqual([JSON.stringify({ envelope_id: 'envelope-1' })]);
    const envelope = item?.envelope as { externalEventId: string; externalEntityId: string };
    expect(envelope.externalEventId).toBe('Ev0EXAMPLE1');
    expect(envelope.externalEntityId).toBe('C0EXAMPLE1:1699999999.000100');
  });

  it('reconnects with backoff after a disconnect envelope', async () => {
    const rig = build();
    await rig.consumer.poll({ maxItems: 5 });
    rig.fire('message', { type: 'disconnect', reason: 'refresh_requested' });
    await tick();
    const early = await rig.consumer.poll({ maxItems: 5 });
    expect(early.ok).toBe(false);
    expect(rig.opened).toHaveLength(1);
    rig.clock.advance(1_000);
    unwrap(await rig.consumer.poll({ maxItems: 5 }));
    expect(rig.opened).toHaveLength(2);
  });

  it('waits to reconnect after the socket closes', async () => {
    const rig = build();
    await rig.consumer.poll({ maxItems: 5 });
    rig.fireClose();
    expect((await rig.consumer.poll({ maxItems: 5 })).ok).toBe(false);
    rig.clock.advance(1_000);
    expect((await rig.consumer.poll({ maxItems: 5 })).ok).toBe(true);
  });

  it('reports unavailable without an app token', async () => {
    const consumer = new SlackSocketConsumer({
      connectorId: 'slack-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      fetchFn: new FakeHttp().fetchFn,
    });
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    if (!polled.ok) {
      expect(polled.error.code).toBe('unavailable');
    }
  });
});

/* ------------------------------------------------------------------ polling feeds */

describe('feed consumers', () => {
  it('sends the incident.io bearer key and orders by update time then id', async () => {
    const fake = new FakeHttp();
    fake.json('GET', '/v2/incidents', {
      incidents: [
        { id: 'INC-2', updated_at: '2026-01-15T12:00:02.000Z' },
        { id: 'INC-1', updated_at: '2026-01-15T12:00:02.000Z' },
        { id: 'INC-3', updated_at: '2026-01-15T12:00:01.000Z' },
      ],
    });
    const consumer = new IncidentIoConsumer({
      connectorId: 'incident-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      fetchFn: fake.fetchFn,
      secrets: memorySecrets({ 'incidentio.api.key': API_KEY }),
    });
    const batch = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(
      batch.items.map((item) => (item.envelope as { externalEntityId: string }).externalEntityId),
    ).toEqual(['INC-3', 'INC-1', 'INC-2']);
    expect(fake.calls[0]?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
  });

  it('uses the PagerDuty token scheme', async () => {
    const fake = new FakeHttp();
    fake.json('GET', '/incidents', { incidents: [] });
    const consumer = new PagerDutyConsumer({
      connectorId: 'pagerduty-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      fetchFn: fake.fetchFn,
      secrets: memorySecrets({ 'pagerduty.api.key': API_KEY }),
    });
    unwrap(await consumer.poll({ maxItems: 10 }));
    expect(fake.calls[0]?.headers['authorization']).toBe(`Token token=${API_KEY}`);
  });

  it('persists the updated_at cursor only after the commit and skips older items afterwards', async () => {
    const fake = new FakeHttp();
    const incidents = [
      { id: 'INC-1', updated_at: '2026-01-15T12:00:01.000Z' },
      { id: 'INC-2', updated_at: '2026-01-15T12:00:02.000Z' },
    ];
    fake.on('GET', '/v2/incidents', () => jsonResponse(200, { incidents }));
    const cursorStore = memoryCursorStore();
    const consumer = new IncidentIoConsumer({
      connectorId: 'incident-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      fetchFn: fake.fetchFn,
      secrets: memorySecrets({ 'incidentio.api.key': API_KEY }),
      cursorStore,
    });
    const batch = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(await cursorStore.load()).toBeNull();
    const first = batch.items[0];
    unwrap(
      await consumer.commit({ partition: first?.partition ?? '', offset: first?.offset ?? 0n }),
    );
    expect(await cursorStore.load()).toBe(
      `${Date.parse('2026-01-15T12:00:01.000Z')}|INC-1`,
    );
    const last = batch.items[1];
    unwrap(await consumer.commit({ partition: last?.partition ?? '', offset: last?.offset ?? 0n }));
    expect(await cursorStore.load()).toBe(
      `${Date.parse('2026-01-15T12:00:02.000Z')}|INC-2`,
    );
    expect(unwrap(await consumer.poll({ maxItems: 10 })).items).toHaveLength(0);
  });

  it('refuses a plain http alertmanager url outside loopback and accepts https', async () => {
    const fake = new FakeHttp();
    fake.json('GET', '/api/v2/alerts', []);
    const build = (url: string): AlertmanagerConsumer =>
      new AlertmanagerConsumer({
        connectorId: 'alerts-main',
        clock: mutableClock(),
        logger: new CapturingLogger(),
        fetchFn: fake.fetchFn,
        url,
      });
    const refused = await build('http://alerts.example.test/api/v2/alerts').poll({ maxItems: 5 });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('validation_failed');
    }
    expect(
      (await build('https://alerts.example.test/api/v2/alerts').poll({ maxItems: 5 })).ok,
    ).toBe(true);
  });

  it('reports unavailable and keeps the key out of logs when the credential is missing', async () => {
    const logger = new CapturingLogger();
    const consumer = new IncidentIoConsumer({
      connectorId: 'incident-main',
      clock: mutableClock(),
      logger,
      fetchFn: new FakeHttp().fetchFn,
      secrets: memorySecrets({}),
    });
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    expect(logger.lines.join('\n')).not.toContain(API_KEY);
  });
});

/* ------------------------------------------------------------------ Kafka and NATS */

describe('KafkaConsumer', () => {
  it('refuses a topic outside the allowlist as forbidden', async () => {
    const consumer = new KafkaConsumer({
      connectorId: 'kafka-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      brokers: ['127.0.0.1:9092'],
      topics: ['ops.alerts', 'payments.ledger'],
      groupId: 'ambrosio',
      loadModule: () => Promise.reject(new Error('must not load')),
    });
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    if (!polled.ok) {
      expect(polled.error.code).toBe('forbidden');
    }
  });

  it('matches the allowlist globs over dot segments', () => {
    expect(
      validateKafkaTopics(['ops.alerts', 'ci.builds', 'deploy.prod', 'data.pipeline-alerts']).ok,
    ).toBe(true);
    for (const topic of ['ops', 'ops.a.b', 'data.other', 'xops.alerts']) {
      const checked = validateKafkaTopics([topic]);
      expect(checked.ok).toBe(false);
    }
  });

  it('runs with auto commit off and commits the next offset only after the bus commit', async () => {
    const harness = kafkaHarness();
    await harness.prepare();
    expect(harness.runArgs[0]?.['autoCommit']).toBe(false);
    await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
    const batch = unwrap(await harness.consumer.poll({ maxItems: 5 }));
    expect(harness.commits).toHaveLength(0);
    const item = batch.items[0];
    expect(item?.partition).toBe('ops.alerts:0');
    unwrap(
      await harness.consumer.commit({
        partition: item?.partition ?? '',
        offset: item?.offset ?? 0n,
      }),
    );
    expect(harness.commits).toEqual([[{ topic: 'ops.alerts', partition: 0, offset: '102' }]]);
  });

  it('uses the topic, partition and offset as the event id when no event-id header exists', async () => {
    const handler: {
      eachMessage:
        ((input: { topic: string; partition: number; message: unknown }) => Promise<void>) | null;
    } = { eachMessage: null };
    class Kafka {
      consumer(): unknown {
        return {
          connect: () => Promise.resolve(),
          subscribe: () => Promise.resolve(),
          run: (args: { eachMessage: NonNullable<typeof handler.eachMessage> }) => {
            handler.eachMessage = args.eachMessage;
            return Promise.resolve();
          },
          commitOffsets: () => Promise.resolve(),
          disconnect: () => Promise.resolve(),
        };
      }
    }
    const consumer = new KafkaConsumer({
      connectorId: 'kafka-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      brokers: ['127.0.0.1:9092'],
      topics: ['ci.builds'],
      groupId: 'ambrosio',
      loadModule: () => Promise.resolve({ Kafka }),
    });
    await consumer.poll({ maxItems: 1 });
    await handler.eachMessage?.({
      topic: 'ci.builds',
      partition: 2,
      message: { offset: '7', value: null },
    });
    const batch = unwrap(await consumer.poll({ maxItems: 5 }));
    expect((batch.items[0]?.envelope as { externalEventId: string }).externalEventId).toBe(
      'ci.builds:2:7',
    );
  });

  it('reports unavailable health and polls as unavailable when kafkajs is not installed', async () => {
    const load = (): Promise<unknown> => Promise.reject(new Error('Cannot find package'));
    const health = await readKafkaConsumerHealth(load);
    expect(health.status).toBe('unavailable');
    const consumer = new KafkaConsumer({
      connectorId: 'kafka-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      brokers: ['127.0.0.1:9092'],
      topics: ['ops.alerts'],
      groupId: 'ambrosio',
      loadModule: load,
    });
    expect((await consumer.health()).status).toBe('unavailable');
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    if (!polled.ok) {
      expect(polled.error.code).toBe('unavailable');
    }
  });
});

describe('NatsJetStreamConsumer', () => {
  it('acknowledges a message only after the bus commits its offset', async () => {
    const harness = natsHarness();
    await harness.prepare();
    await harness.emit([{ eventId: 'evt-1', entity: 'alerts', type: 'incident.created' }]);
    const batch = unwrap(await harness.consumer.poll({ maxItems: 5 }));
    expect(harness.acks).toEqual([]);
    const item = batch.items[0];
    unwrap(
      await harness.consumer.commit({
        partition: item?.partition ?? '',
        offset: item?.offset ?? 0n,
      }),
    );
    expect(harness.acks).toEqual([1]);
  });

  it('negatively acknowledges uncommitted messages on close', async () => {
    const harness = natsHarness();
    await harness.prepare();
    await harness.emit([{ eventId: 'evt-1', entity: 'alerts', type: 'incident.created' }]);
    unwrap(await harness.consumer.poll({ maxItems: 5 }));
    unwrap(await harness.consumer.close());
    expect(harness.naks).toEqual([1]);
    expect(harness.acks).toEqual([]);
  });

  it('reports unavailable when the nats package is not installed or credentials are absent', async () => {
    const load = (): Promise<unknown> => Promise.reject(new Error('Cannot find package'));
    expect((await readNatsConsumerHealth(load)).status).toBe('unavailable');
    const consumer = new NatsJetStreamConsumer({
      connectorId: 'nats-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      servers: ['nats://127.0.0.1:4222'],
      stream: 'OPS',
      durable: 'ambrosio',
      loadModule: load,
    });
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    const noCreds = new NatsJetStreamConsumer({
      connectorId: 'nats-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      secrets: memorySecrets({}),
      servers: ['nats://127.0.0.1:4222'],
      stream: 'OPS',
      durable: 'ambrosio',
      loadModule: () =>
        Promise.resolve({ connect: () => undefined, credsAuthenticator: () => undefined }),
    });
    expect((await noCreds.poll({ maxItems: 5 })).ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ local replay */

describe('LocalJsonlConsumer', () => {
  async function setup(options: { startedAt?: Date; files?: readonly string[] } = {}): Promise<{
    consumer: LocalJsonlConsumer;
    dir: string;
  }> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-replay-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dir = path.join(root, 'signals');
    await mkdir(dir);
    const consumer = new LocalJsonlConsumer({
      connectorId: 'local-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      signalsDir: dir,
      startedAt: options.startedAt ?? new Date(0),
      ...(options.files === undefined ? {} : { files: options.files }),
    });
    return { consumer, dir };
  }

  const line = (id: string): string =>
    JSON.stringify({
      externalEventId: id,
      externalEntityId: 'INC-1',
      topicOrChannel: 'replay',
      eventType: 'incident.created',
    });

  it('refuses a file that resolves outside the signals directory', async () => {
    const { consumer } = await setup({ files: ['../outside.jsonl'] });
    const polled = await consumer.poll({ maxItems: 5 });
    expect(polled.ok).toBe(false);
    if (!polled.ok) {
      expect(polled.error.code).toBe('forbidden');
    }
  });

  it('waits for a partial trailing line and delivers it once it is complete', async () => {
    const { consumer, dir } = await setup();
    const file = path.join(dir, 'replay.jsonl');
    await writeFile(file, `${line('evt-1')}\n${line('evt-2').slice(0, 20)}`);
    const first = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(first.items).toHaveLength(1);
    await appendFile(file, `${line('evt-2').slice(20)}\n`);
    const second = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(
      second.items.map((item) => (item.envelope as { externalEventId: string }).externalEventId),
    ).toEqual(['evt-1', 'evt-2']);
  });

  it('uses the byte position after each line as the offset', async () => {
    const { consumer, dir } = await setup();
    const text = `${line('evt-1')}\n${line('evt-2')}\n`;
    await writeFile(path.join(dir, 'replay.jsonl'), text);
    const batch = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(batch.items.map((item) => item.offset)).toEqual([
      BigInt(Buffer.byteLength(`${line('evt-1')}\n`)),
      BigInt(Buffer.byteLength(text)),
    ]);
    expect(batch.items[0]?.partition).toBe('replay.jsonl');
  });

  it('marks events from a file older than the consumer start as backfill', async () => {
    const { consumer, dir } = await setup({ startedAt: new Date('2030-01-01T00:00:00.000Z') });
    const file = path.join(dir, 'old.jsonl');
    await writeFile(file, `${line('evt-1')}\n`);
    await utimes(file, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'));
    const batch = unwrap(await consumer.poll({ maxItems: 10 }));
    expect((batch.items[0]?.envelope as { lane: string }).lane).toBe('backfill');
  });

  it('forwards a malformed line as an invalid envelope for the bus to dead-letter', async () => {
    const { consumer, dir } = await setup();
    await writeFile(path.join(dir, 'replay.jsonl'), 'not json\n');
    const batch = unwrap(await consumer.poll({ maxItems: 10 }));
    expect(batch.items).toHaveLength(1);
    expect(batch.items[0]?.envelope).toEqual({ malformedLine: 'not json' });
  });
});

/* ------------------------------------------------------------------ git and CI */

describe('GitCiConsumer', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  const US = '\u001f';

  function build(logOutputs: string[]): {
    consumer: GitCiConsumer;
    gitCalls: (readonly string[])[];
    checkCalls: string[];
    checks: {
      current: {
        id: number;
        name: string;
        status: string;
        conclusion: string | null;
        html_url: string | null;
      }[];
    };
  } {
    const gitCalls: (readonly string[])[] = [];
    const checkCalls: string[] = [];
    const checks = {
      current: [] as {
        id: number;
        name: string;
        status: string;
        conclusion: string | null;
        html_url: string | null;
      }[],
    };
    const consumer = new GitCiConsumer({
      connectorId: 'gitci-main',
      clock: mutableClock(),
      logger: new CapturingLogger(),
      repositories: [
        { slug: 'example-org/example-repo', path: '/tmp/example-repo', refs: ['main'] },
      ],
      git: {
        validateRefName: (_repo: string, ref: string) => Promise.resolve(ok(ref)),
        exec: (_repo: string, args: readonly string[]) => {
          gitCalls.push(args);
          const stdout = logOutputs.shift();
          return Promise.resolve(
            stdout === undefined
              ? err(appError('external_failed', 'unexpected git call'))
              : ok({ exitCode: 0, stdout, stderr: '', durationMs: 1 }),
          );
        },
      },
      checks: {
        checkRuns: (repo: string, sha: string) => {
          checkCalls.push(`${repo}:${sha}`);
          return Promise.resolve(ok(checks.current));
        },
      },
    });
    return { consumer, gitCalls, checkCalls, checks };
  }

  const commitLine = (sha: string, subject: string): string =>
    `${sha}${US}Example Author${US}2026-01-15T11:00:00+00:00${US}${subject}`;

  it('emits each new commit once and reads history with git log only', async () => {
    const rig = build([commitLine(SHA_A, 'first'), commitLine(SHA_B, 'second')]);
    const first = unwrap(await rig.consumer.poll({ maxItems: 10 }));
    expect(first.items).toHaveLength(1);
    const item = first.items[0];
    unwrap(
      await rig.consumer.commit({ partition: item?.partition ?? '', offset: item?.offset ?? 0n }),
    );
    const second = unwrap(await rig.consumer.poll({ maxItems: 10 }));
    expect((second.items[0]?.envelope as { externalEventId: string }).externalEventId).toBe(
      `example-org/example-repo:${SHA_B}`,
    );
    expect(rig.gitCalls.every((args) => args[0] === 'log')).toBe(true);
    expect(rig.gitCalls[1]?.join(' ')).toContain(`${SHA_A}..main`);
  });

  it('emits a finished CI check once per commit and check name', async () => {
    const rig = build([commitLine(SHA_A, 'first'), '', '']);
    rig.checks.current = [
      { id: 1, name: 'build', status: 'completed', conclusion: 'failure', html_url: null },
      { id: 2, name: 'lint', status: 'in_progress', conclusion: null, html_url: null },
    ];
    const first = unwrap(await rig.consumer.poll({ maxItems: 10 }));
    const types = first.items.map((item) => (item.envelope as { eventType: string }).eventType);
    expect(types).toEqual(['git.commit', 'ci.check.failure']);
    for (const item of first.items) {
      unwrap(await rig.consumer.commit({ partition: item.partition, offset: item.offset }));
    }
    const second = unwrap(await rig.consumer.poll({ maxItems: 10 }));
    expect(second.items).toHaveLength(0);
    rig.checks.current = [
      { id: 2, name: 'lint', status: 'completed', conclusion: 'success', html_url: null },
    ];
    const third = unwrap(await rig.consumer.poll({ maxItems: 10 }));
    expect(
      third.items.map((item) => (item.envelope as { externalEventId: string }).externalEventId),
    ).toEqual([`example-org/example-repo:${SHA_A}:lint`]);
  });
});

/* ------------------------------------------------------------------ outbound only */

describe('signal consumers never listen', () => {
  it('make no listen or createServer call across a full start and stop cycle', async () => {
    const listen = vi.spyOn(net.Server.prototype, 'listen');
    const createServer = vi.spyOn(http, 'createServer');
    try {
      for (const [, factory] of harnessFactories) {
        const harness = await factory();
        await harness.prepare();
        await harness.emit([{ eventId: 'evt-1', entity: 'INC-1', type: 'incident.created' }]);
        await harness.consumer.poll({ maxItems: 5 });
        await harness.consumer.close();
      }
      expect(listen).not.toHaveBeenCalled();
      expect(createServer).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      createServer.mockRestore();
    }
  });

  it('contains no server construction in the consumer sources', async () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const files = (await readdir(dir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const source = await readFile(path.join(dir, name), 'utf8');
      expect(source).not.toMatch(/createServer|\.listen\(|WebSocketServer/);
    }
  });
});
