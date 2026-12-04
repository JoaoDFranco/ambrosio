// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError, err, ok } from '@ambrosio/kernel';
import type { SignalConnectorKind, SignalEnvelope } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type { ConsumedItem } from './ports/signal-consumer-port';
import { SignalBusService, signalConsumeJobHandler } from './signal-bus-service';
import {
  InMemorySignalEventStore,
  ScriptedSignalConsumer,
  ScriptedTriageHandler,
} from './testing/signal-fakes';

const ctx: UseCaseContext = {
  actor: 'job.worker',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function envelope(overrides: Partial<SignalEnvelope> = {}): SignalEnvelope {
  return {
    connectorId: 'c1',
    connectorKind: 'incident-io',
    externalEventId: 'e1',
    externalEntityId: 'inc-1',
    topicOrChannel: 'incidents',
    eventType: 'incident.created',
    senderIsBot: false,
    lane: 'live',
    occurredAt: '2026-03-01T10:00:00.000Z',
    receivedAt: '2026-03-01T10:00:01.000Z',
    payload: { title: 'Disk full' },
    classification: 'internal',
    ...overrides,
  };
}

function item(raw: unknown, offset: number, partition = 'p0'): ConsumedItem {
  return { envelope: raw, offset: BigInt(offset), partition };
}

function setup(
  items: readonly ConsumedItem[],
  options: {
    kind?: SignalConnectorKind;
    toggle?: 'on' | 'off';
    settings?: ConstructorParameters<typeof StaticSettings>[0];
  } = {},
) {
  let tick = 0;
  const clock = { current: new Date('2026-03-01T10:00:00.000Z') };
  const events = new RecordingEventSink();
  const deps: AppDeps = {
    clock: { now: () => clock.current },
    ids: { next: () => `id-${String(++tick).padStart(3, '0')}` },
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(options.settings ?? {}),
    toggles: new StaticToggles({ 'signals.enabled': options.toggle ?? 'on' }),
    logger: newRecordingLogger(),
  };
  const consumer = new ScriptedSignalConsumer('c1', options.kind ?? 'incident-io', [
    ok({ connectorId: 'c1', items }),
  ]);
  const store = new InMemorySignalEventStore();
  const triage = new ScriptedTriageHandler();
  const service = new SignalBusService(deps, { consumers: [consumer], store, triage });
  return { service, consumer, store, triage, events, clock };
}

describe('SignalBusService', () => {
  it('suppresses a duplicate event and counts it', async () => {
    const { service, store } = setup([item(envelope(), 1), item(envelope(), 2)]);
    const result = await service.consumeOnce(ctx, {});
    expect(result.ok && result.value).toEqual({ inserted: 1, duplicates: 1, invalid: 0 });
    expect(store.events.size).toBe(1);
  });

  it('emits one received event per inserted signal', async () => {
    const { service, events } = setup([item(envelope(), 1), item(envelope(), 2)]);
    await service.consumeOnce(ctx, {});
    expect(events.events.map((event) => event.type)).toEqual(['signal.received']);
  });

  it('keeps per-partition order: created, then escalated, then resolved', async () => {
    const created = envelope({ externalEventId: 'a', eventType: 'incident.created' });
    const escalated = envelope({ externalEventId: 'b', eventType: 'incident.escalated' });
    const resolved = envelope({ externalEventId: 'c', eventType: 'incident.resolved' });
    const { service, triage } = setup([item(resolved, 3), item(created, 1), item(escalated, 2)]);
    await service.consumeOnce(ctx, {});
    const order: bigint[] = [];
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await service.processOnce(ctx);
      expect(result.ok && result.value.processed).toBe(1);
    }
    for (const handled of triage.handled) order.push(handled.offset);
    expect(order).toEqual([1n, 2n, 3n]);
  });

  it('processes live events before backfill', async () => {
    const backfill = envelope({ externalEventId: 'b', externalEntityId: 'x', lane: 'backfill' });
    const live = envelope({ externalEventId: 'l', externalEntityId: 'y', lane: 'live' });
    const { service, triage } = setup([item(backfill, 1), item(live, 2)]);
    await service.consumeOnce(ctx, {});
    await service.processOnce(ctx);
    expect(triage.handled.map((entry) => entry.partitionKey)).toEqual(['c1:y', 'c1:x']);
  });

  it('commits an offset only after the event is persisted', async () => {
    const { service, consumer, store } = setup([item(envelope(), 5)]);
    await service.consumeOnce(ctx, {});
    expect(consumer.commits).toEqual([{ partition: 'p0', offset: 5n }]);
    expect(store.committed.get('c1\u0000p0')?.offset).toBe('5');
  });

  it('holds the commit behind a gap in the persisted offsets', async () => {
    const { service, consumer, store } = setup([item(envelope(), 3)]);
    store.seedUnpersistedOffset('c1', 'p0', 2n);
    store.noteOffset('c1', 'p0', 1n, true);
    await service.consumeOnce(ctx, {});
    expect(consumer.commits).toEqual([{ partition: 'p0', offset: 1n }]);
  });

  it('creates no duplicates when a commit failure is followed by a re-poll', async () => {
    const batch = [item(envelope(), 1)];
    const { service, consumer, store } = setup(batch);
    consumer.failNextCommits(1);
    const first = await service.consumeOnce(ctx, {});
    expect(first.ok && first.value.inserted).toBe(1);
    expect(consumer.commits).toEqual([]);
    consumer.enqueue(ok({ connectorId: 'c1', items: batch }));
    const second = await service.consumeOnce(ctx, {});
    expect(second.ok && second.value).toEqual({ inserted: 0, duplicates: 1, invalid: 0 });
    expect(store.events.size).toBe(1);
    expect(consumer.commits).toEqual([{ partition: 'p0', offset: 1n }]);
  });

  it('retries a failing event with backoff and dead-letters the third failure', async () => {
    const { service, store, triage, clock } = setup([item(envelope(), 1)]);
    await service.consumeOnce(ctx, {});
    triage.failTimes('id-001', 5);
    const first = await service.processOnce(ctx);
    expect(first.ok && first.value).toEqual({ processed: 0, retried: 1, deadLettered: 0 });
    const early = await service.processOnce(ctx);
    expect(early.ok && early.value).toEqual({ processed: 0, retried: 0, deadLettered: 0 });
    clock.current = new Date(clock.current.getTime() + 1_000);
    const second = await service.processOnce(ctx);
    expect(second.ok && second.value.retried).toBe(1);
    clock.current = new Date(clock.current.getTime() + 2_000);
    const third = await service.processOnce(ctx);
    expect(third.ok && third.value).toEqual({ processed: 0, retried: 0, deadLettered: 1 });
    const record = store.deadLetters.get('id-001');
    expect(record?.attempts).toBe(3);
    expect(record?.lastError).toBe('external_failed');
  });

  it('requeues a dead-lettered event on replay and processes it', async () => {
    const { service, store, triage, clock } = setup([item(envelope(), 1)]);
    await service.consumeOnce(ctx, {});
    triage.failTimes('id-001', 3);
    for (let tick = 0; tick < 3; tick += 1) {
      await service.processOnce(ctx);
      clock.current = new Date(clock.current.getTime() + 10_000);
    }
    expect(store.deadLetters.size).toBe(1);
    const replayed = await service.replayDeadLetters(ctx, { ids: 'all' });
    expect(replayed.ok && replayed.value).toEqual({ requeued: 1 });
    const again = await service.processOnce(ctx);
    expect(again.ok && again.value.processed).toBe(1);
  });

  it('dead-letters invalid envelopes and Kafka topics outside the allowlist', async () => {
    const kafka = (topic: string, id: string): SignalEnvelope =>
      envelope({ connectorKind: 'kafka', topicOrChannel: topic, externalEventId: id });
    const { service, store } = setup(
      [
        item({ nonsense: true }, 1),
        item(kafka('secret.topic', 'k1'), 2),
        item(kafka('ops.alerts', 'k2'), 3),
      ],
      { kind: 'kafka' },
    );
    const result = await service.consumeOnce(ctx, {});
    expect(result.ok && result.value).toEqual({ inserted: 1, duplicates: 0, invalid: 2 });
    const errors = [...store.deadLetters.values()].map((row) => row.lastError.split(':')[0]);
    expect(errors).toEqual(['schema_mismatch', 'forbidden']);
  });

  it('commits past a dead-lettered envelope so it does not block later offsets', async () => {
    const { service, consumer } = setup([item({ nonsense: true }, 1), item(envelope(), 2)]);
    await service.consumeOnce(ctx, {});
    expect(consumer.commits).toEqual([{ partition: 'p0', offset: 2n }]);
  });

  it('returns toggle_off when signals are switched off', async () => {
    const { service, consumer } = setup([item(envelope(), 1)], { toggle: 'off' });
    const result = await service.consumeOnce(ctx, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('toggle_off');
    expect(consumer.pollCount).toBe(0);
  });

  it('keeps going when a consumer poll fails', async () => {
    const { service, consumer } = setup([]);
    consumer.enqueue(err(appError('unavailable', 'source down')));
    const result = await service.consumeOnce(ctx, {});
    expect(result.ok && result.value).toEqual({ inserted: 0, duplicates: 0, invalid: 0 });
  });

  it('makes the processing counts add up to the batch size', async () => {
    const items = ['a', 'b', 'c', 'd'].map((id, index) =>
      item(envelope({ externalEventId: id, externalEntityId: `ent-${id}` }), index + 1),
    );
    const { service, triage } = setup(items);
    await service.consumeOnce(ctx, {});
    triage.failTimes('id-002', 1);
    triage.failTimes('id-003', 3);
    const result = await service.processOnce(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.processed + result.value.retried + result.value.deadLettered).toBe(
        triage.handled.length,
      );
      expect(triage.handled.length).toBe(4);
    }
  });

  it('reports committed offset, pending and dead-letter counts per connector', async () => {
    const { service } = setup([item(envelope(), 4)]);
    await service.consumeOnce(ctx, {});
    const status = await service.status(ctx);
    expect(status.ok && status.value).toEqual([
      { connectorId: 'c1', committed: '4', pending: 1, deadLettered: 0 },
    ]);
  });

  it('runs one intake pass and one processing pass as the consume job', async () => {
    const { service, triage } = setup([item(envelope(), 1)]);
    const handler = signalConsumeJobHandler(service);
    const outcome = await handler(
      {
        id: 'j',
        kind: 'signal.consume',
        status: 'running',
        dedupeKey: null,
        attempts: 1,
        maxAttempts: 3,
        runAt: new Date('2026-03-01T10:00:00.000Z'),
        leaseExpiresAt: null,
        lastError: null,
      } as never,
      ctx,
    );
    expect(outcome.ok).toBe(true);
    expect(triage.handled).toHaveLength(1);
  });
});
