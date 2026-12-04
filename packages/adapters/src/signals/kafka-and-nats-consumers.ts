// SPDX-License-Identifier: Apache-2.0
// Kafka and NATS JetStream signal consumers. Both client libraries are optional dependencies that
// are loaded on first use; when one is not installed the consumer reports itself unavailable.
// Offsets and acknowledgements move only after the bus has committed the matching item.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { SecretStore } from '../secrets/keychain';

import {
  BufferedSignalConsumer,
  buildSignalEnvelope,
  PushInbox,
  type BufferedConsumerDeps,
  type FetchInput,
  type SourceRecord,
} from './slack-and-incident-consumers';

export const KAFKA_TOPIC_ALLOWLIST: readonly string[] = [
  'ops.*',
  'ci.*',
  'deploy.*',
  'data.pipeline-alerts',
];
export const KAFKA_SASL_USERNAME_SECRET = 'kafka.sasl.username';
export const KAFKA_SASL_PASSWORD_SECRET = 'kafka.sasl.password';
export const NATS_CREDENTIALS_SECRET = 'nats.credentials';
export const NATS_NAK_DELAY_MS = 5_000;
export const NATS_FETCH_EXPIRES_MS = 1_000;

export type ConsumerHealth =
  { readonly status: 'ready' } | { readonly status: 'unavailable'; readonly reason: string };

export type ModuleLoader = () => Promise<unknown>;

async function importOptional(specifier: string): Promise<unknown> {
  return (await import(specifier)) as unknown;
}

export const loadKafkajs: ModuleLoader = () => importOptional('kafkajs');
export const loadNats: ModuleLoader = () => importOptional('nats');

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function pick(module: unknown, name: string): unknown {
  const top = asRecord(module);
  if (top === null) {
    return undefined;
  }
  return top[name] ?? asRecord(top['default'])?.[name];
}

async function checkModule(
  load: ModuleLoader,
  packageName: string,
  exportName: string,
): Promise<ConsumerHealth> {
  try {
    const module = await load();
    if (typeof pick(module, exportName) !== 'function') {
      return { status: 'unavailable', reason: `${packageName} does not export ${exportName}` };
    }
    return { status: 'ready' };
  } catch {
    return {
      status: 'unavailable',
      reason: `the optional package ${packageName} is not installed`,
    };
  }
}

export function readKafkaConsumerHealth(load: ModuleLoader = loadKafkajs): Promise<ConsumerHealth> {
  return checkModule(load, 'kafkajs', 'Kafka');
}

export function readNatsConsumerHealth(load: ModuleLoader = loadNats): Promise<ConsumerHealth> {
  return checkModule(load, 'nats', 'connect');
}

function globToRegExp(pattern: string): RegExp {
  const segments = pattern.split('.').map((segment) =>
    segment
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^.]+'),
  );
  return new RegExp(`^${segments.join('\\.')}$`);
}

export function isAllowedKafkaTopic(topic: string): boolean {
  return KAFKA_TOPIC_ALLOWLIST.some((pattern) => globToRegExp(pattern).test(topic));
}

/** Every topic must match the allowlist; one miss refuses the whole subscription. */
export function validateKafkaTopics(topics: readonly string[]): Result<readonly string[]> {
  if (topics.length === 0) {
    return err(appError('validation_failed', 'At least one Kafka topic is required'));
  }
  const refused = topics.filter((topic) => !isAllowedKafkaTopic(topic));
  if (refused.length > 0) {
    return err(
      appError('forbidden', 'A Kafka topic is outside the allowlist', { topics: refused }),
    );
  }
  return ok(topics);
}

function decodePayload(bytes: Uint8Array | null | undefined): unknown {
  if (bytes === null || bytes === undefined) {
    return null;
  }
  const decoded = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(decoded) as unknown;
  } catch {
    return decoded;
  }
}

/* ------------------------------------------------------------------ Kafka */

export type KafkaMessageLike = {
  readonly offset: string;
  readonly key?: Uint8Array | null;
  readonly value: Uint8Array | null;
  readonly timestamp?: string;
  readonly headers?: Readonly<
    Record<string, Uint8Array | string | readonly (Uint8Array | string)[] | undefined>
  >;
};

export type KafkaClientConsumer = {
  connect(): Promise<void>;
  subscribe(input: { topics: readonly string[]; fromBeginning: boolean }): Promise<void>;
  run(input: {
    autoCommit: false;
    eachMessage: (input: {
      topic: string;
      partition: number;
      message: KafkaMessageLike;
    }) => Promise<void>;
  }): Promise<void>;
  commitOffsets(
    offsets: readonly { topic: string; partition: number; offset: string }[],
  ): Promise<void>;
  disconnect(): Promise<void>;
};

export type KafkaConsumerDeps = BufferedConsumerDeps & {
  readonly secrets: SecretStore;
  readonly brokers: readonly string[];
  readonly topics: readonly string[];
  readonly groupId: string;
  readonly clientId?: string;
  readonly ssl?: boolean;
  readonly loadModule?: ModuleLoader;
};

function headerText(headers: KafkaMessageLike['headers'], name: string): string | undefined {
  const raw = headers?.[name];
  const first: Uint8Array | string | undefined = Array.isArray(raw)
    ? (raw as readonly (Uint8Array | string)[])[0]
    : (raw as Uint8Array | string | undefined);
  if (first === undefined) {
    return undefined;
  }
  const value = typeof first === 'string' ? first : new TextDecoder().decode(first);
  return value === '' ? undefined : value;
}

export class KafkaConsumer extends BufferedSignalConsumer {
  readonly kind = 'kafka' as const;
  private readonly deps: KafkaConsumerDeps;
  private readonly inbox = new PushInbox<SourceRecord>();
  private client: KafkaClientConsumer | null = null;

  constructor(deps: KafkaConsumerDeps) {
    super(deps);
    this.deps = deps;
  }

  health(): Promise<ConsumerHealth> {
    return readKafkaConsumerHealth(this.deps.loadModule ?? loadKafkajs);
  }

  protected async fetchRecords(): Promise<Result<readonly SourceRecord[]>> {
    if (this.client === null) {
      const started = await this.start();
      if (!started.ok) {
        return started;
      }
    }
    return ok(this.inbox.drain(1_000));
  }

  protected override async commitSource(input: {
    partition: string;
    offset: bigint;
  }): Promise<Result<void>> {
    const client = this.client;
    if (client === null) {
      return this.failure('unavailable', 'The Kafka consumer is not connected');
    }
    const split = input.partition.lastIndexOf(':');
    const topic = input.partition.slice(0, split);
    const partition = Number(input.partition.slice(split + 1));
    if (split <= 0 || !Number.isInteger(partition)) {
      return this.failure('validation_failed', 'The Kafka partition identifier is malformed');
    }
    try {
      await client.commitOffsets([{ topic, partition, offset: (input.offset + 1n).toString() }]);
      return ok(undefined);
    } catch (cause) {
      return this.failure('external_failed', 'Kafka rejected the offset commit', cause);
    }
  }

  protected async shutdown(): Promise<Result<void>> {
    const client = this.client;
    this.client = null;
    this.inbox.releaseWaiters();
    if (client === null) {
      return ok(undefined);
    }
    try {
      await client.disconnect();
      return ok(undefined);
    } catch (cause) {
      return this.failure('external_failed', 'Kafka did not disconnect cleanly', cause);
    }
  }

  private async start(): Promise<Result<void>> {
    const topics = validateKafkaTopics(this.deps.topics);
    if (!topics.ok) {
      return topics;
    }
    let module: unknown;
    try {
      module = await (this.deps.loadModule ?? loadKafkajs)();
    } catch {
      return this.failure('unavailable', 'The optional package kafkajs is not installed');
    }
    const Kafka = pick(module, 'Kafka');
    if (typeof Kafka !== 'function') {
      return this.failure('unavailable', 'kafkajs does not export Kafka');
    }
    const username = await this.deps.secrets.get(KAFKA_SASL_USERNAME_SECRET);
    const password = await this.deps.secrets.get(KAFKA_SASL_PASSWORD_SECRET);
    if (!username.ok || !password.ok) {
      return this.failure('unavailable', 'Workspace keychain could not be read for Kafka');
    }
    const hasUsername = username.value !== null;
    const hasPassword = password.value !== null;
    if (hasUsername !== hasPassword) {
      return this.failure('validation_failed', 'Kafka SASL credentials must be configured as a pair');
    }
    const sasl =
      hasUsername && hasPassword
        ? {
            mechanism: 'plain',
            username: username.value.reveal(),
            password: password.value.reveal(),
          }
        : undefined;
    try {
      const kafka = new (
        Kafka as new (config: Record<string, unknown>) => {
          consumer(config: { groupId: string }): KafkaClientConsumer;
        }
      )({
        clientId: this.deps.clientId ?? 'ambrosio',
        brokers: [...this.deps.brokers],
        ssl: this.deps.ssl ?? sasl !== undefined,
        ...(sasl === undefined ? {} : { sasl }),
      });
      const client = kafka.consumer({ groupId: this.deps.groupId });
      await client.connect();
      await client.subscribe({ topics: topics.value, fromBeginning: false });
      await client.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          await this.inbox.waitForRoom();
          this.inbox.push(this.toRecord(topic, partition, message));
        },
      });
      this.client = client;
      return ok(undefined);
    } catch (cause) {
      return this.failure('unavailable', 'Kafka could not be started', cause);
    }
  }

  private toRecord(topic: string, partition: number, message: KafkaMessageLike): SourceRecord {
    const position = `${topic}:${partition}:${message.offset}`;
    const externalEventId = headerText(message.headers, 'event-id') ?? position;
    const key =
      message.key === null || message.key === undefined
        ? undefined
        : new TextDecoder().decode(message.key);
    const now = this.clock.now();
    const stamp = message.timestamp === undefined ? Number.NaN : Number(message.timestamp);
    return {
      dedupKey: externalEventId,
      partition: `${topic}:${partition}`,
      offset: BigInt(message.offset),
      envelope: buildSignalEnvelope({
        connectorId: this.connectorId,
        connectorKind: 'kafka',
        externalEventId,
        externalEntityId: key === undefined || key === '' ? `${topic}:${partition}` : key,
        topicOrChannel: topic,
        eventType: headerText(message.headers, 'event-type') ?? 'kafka.message',
        occurredAt: Number.isFinite(stamp) ? new Date(stamp) : now,
        receivedAt: now,
        payload: decodePayload(message.value),
      }),
    };
  }
}

/* ------------------------------------------------------------------ NATS JetStream */

export type NatsMessageLike = {
  readonly subject: string;
  readonly seq: number;
  readonly data: Uint8Array;
  readonly headers?: { get(name: string): string } | undefined;
  ack(): void;
  nak(delayMs?: number): void;
  term(): void;
};

export type NatsPullConsumer = {
  fetch(input: { max_messages: number; expires: number }): Promise<AsyncIterable<NatsMessageLike>>;
};

export type NatsConnectionLike = {
  jetstream(): {
    consumers: { get(stream: string, durable: string): Promise<NatsPullConsumer> };
  };
  drain(): Promise<void>;
};

export type NatsJetStreamConsumerDeps = BufferedConsumerDeps & {
  readonly secrets: SecretStore;
  readonly servers: readonly string[];
  readonly stream: string;
  readonly durable: string;
  readonly loadModule?: ModuleLoader;
};

type Inflight = { readonly message: NatsMessageLike; acknowledged: boolean };

export class NatsJetStreamConsumer extends BufferedSignalConsumer {
  readonly kind = 'nats-jetstream' as const;
  private readonly deps: NatsJetStreamConsumerDeps;
  private connection: NatsConnectionLike | null = null;
  private pull: NatsPullConsumer | null = null;
  private readonly inflight = new Set<Inflight>();

  constructor(deps: NatsJetStreamConsumerDeps) {
    super(deps);
    this.deps = deps;
  }

  health(): Promise<ConsumerHealth> {
    return readNatsConsumerHealth(this.deps.loadModule ?? loadNats);
  }

  protected async fetchRecords(input: FetchInput): Promise<Result<readonly SourceRecord[]>> {
    if (this.pull === null) {
      const started = await this.start();
      if (!started.ok) {
        return started;
      }
    }
    const pull = this.pull;
    if (pull === null) {
      return this.failure('unavailable', 'The NATS consumer is not connected');
    }
    const records: SourceRecord[] = [];
    try {
      const messages = await pull.fetch({
        max_messages: input.maxItems,
        expires: NATS_FETCH_EXPIRES_MS,
      });
      for await (const message of messages) {
        records.push(this.toRecord(message));
        if (records.length >= input.maxItems) {
          break;
        }
      }
    } catch (cause) {
      if (records.length === 0) {
        return this.failure('unavailable', 'NATS could not deliver messages', cause);
      }
    }
    return ok(records);
  }

  protected async shutdown(): Promise<Result<void>> {
    for (const entry of this.inflight) {
      if (!entry.acknowledged) {
        entry.message.nak(NATS_NAK_DELAY_MS);
      }
    }
    this.inflight.clear();
    const connection = this.connection;
    this.connection = null;
    this.pull = null;
    if (connection === null) {
      return ok(undefined);
    }
    try {
      await connection.drain();
      return ok(undefined);
    } catch (cause) {
      return this.failure('external_failed', 'NATS did not drain cleanly', cause);
    }
  }

  private async start(): Promise<Result<void>> {
    let module: unknown;
    try {
      module = await (this.deps.loadModule ?? loadNats)();
    } catch {
      return this.failure('unavailable', 'The optional package nats is not installed');
    }
    const connect = pick(module, 'connect');
    const credsAuthenticator = pick(module, 'credsAuthenticator');
    if (typeof connect !== 'function' || typeof credsAuthenticator !== 'function') {
      return this.failure('unavailable', 'nats does not export connect and credsAuthenticator');
    }
    const credentials = await this.deps.secrets.get(NATS_CREDENTIALS_SECRET);
    if (!credentials.ok || credentials.value === null) {
      return this.failure('unavailable', 'The NATS credentials are not in the keychain');
    }
    try {
      const connection = await (
        connect as (options: Record<string, unknown>) => Promise<NatsConnectionLike>
      )({
        servers: [...this.deps.servers],
        authenticator: (credsAuthenticator as (bytes: Uint8Array) => unknown)(
          new TextEncoder().encode(credentials.value.reveal()),
        ),
      });
      this.pull = await connection.jetstream().consumers.get(this.deps.stream, this.deps.durable);
      this.connection = connection;
      return ok(undefined);
    } catch (cause) {
      return this.failure('unavailable', 'NATS could not be started', cause);
    }
  }

  private toRecord(message: NatsMessageLike): SourceRecord {
    const entry: Inflight = { message, acknowledged: false };
    this.inflight.add(entry);
    const now = this.clock.now();
    const headerValue = (name: string): string | undefined => {
      const value = message.headers?.get(name);
      return value === undefined || value === '' ? undefined : value;
    };
    const position = `${this.deps.stream}:${message.seq}`;
    const externalEventId = headerValue('Nats-Msg-Id') ?? position;
    return {
      dedupKey: externalEventId,
      partition: this.deps.stream,
      offset: BigInt(message.seq),
      onCommit: () => {
        message.ack();
        entry.acknowledged = true;
        this.inflight.delete(entry);
        return Promise.resolve(ok(undefined));
      },
      envelope: buildSignalEnvelope({
        connectorId: this.connectorId,
        connectorKind: 'nats-jetstream',
        externalEventId,
        externalEntityId: message.subject,
        topicOrChannel: message.subject,
        eventType: headerValue('event-type') ?? 'nats.message',
        occurredAt: now,
        receivedAt: now,
        payload: decodePayload(message.data),
      }),
    };
  }
}
