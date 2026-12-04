// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { SignalEnvelope } from '@ambrosio/schemas';

import {
  SIGNAL_BACKOFF_BASE_MS,
  dedupeKeyOf,
  decideFailure,
  nextCommittableOffset,
  partitionKeyOf,
  planNextBatch,
  type PendingSignal,
} from './signal-partition-ordering';

function envelope(over: Partial<SignalEnvelope> & { externalEventId: string }): SignalEnvelope {
  return {
    connectorId: 'conn-1',
    connectorKind: 'incident-io',
    externalEntityId: 'INC-1001',
    topicOrChannel: 'ops.incidents',
    eventType: 'incident.created',
    senderIsBot: false,
    lane: 'live',
    occurredAt: '2026-01-01T10:00:00Z',
    receivedAt: '2026-01-01T10:00:00Z',
    payload: {},
    classification: 'internal',
    ...over,
  };
}

function pendingOf(
  offset: number,
  over: Partial<SignalEnvelope> & { externalEventId: string },
  extra: Partial<PendingSignal> = {},
): PendingSignal {
  return { envelope: envelope(over), offset: BigInt(offset), attempts: 0, ...extra };
}

const NOW = '2026-01-01T12:00:00Z';

describe('signal partition ordering', () => {
  it('processes created, escalated and resolved in offset order on one partition even when shuffled', () => {
    const created = pendingOf(1, { externalEventId: 'e1', eventType: 'incident.created' });
    const escalated = pendingOf(2, { externalEventId: 'e2', eventType: 'incident.escalated' });
    const resolved = pendingOf(3, { externalEventId: 'e3', eventType: 'incident.resolved' });
    const remaining = [resolved, created, escalated];
    const processed: string[] = [];
    while (remaining.length > 0) {
      const batch = planNextBatch(remaining, new Set(), NOW, { live: 10, backfill: 10 });
      expect(batch).toHaveLength(1);
      const head = batch[0];
      if (head === undefined) {
        throw new Error('expected a batch');
      }
      processed.push(head.envelope.eventType);
      remaining.splice(remaining.indexOf(head), 1);
    }
    expect(processed).toEqual(['incident.created', 'incident.escalated', 'incident.resolved']);
  });

  it('does not mutate the pending input', () => {
    const input = [
      pendingOf(2, { externalEventId: 'e2' }),
      pendingOf(1, { externalEventId: 'e1' }),
    ];
    const copy = [...input];
    planNextBatch(input, new Set(), NOW, { live: 5, backfill: 5 });
    expect(input).toEqual(copy);
  });

  it('skips a partition that is already in flight', () => {
    const a = pendingOf(1, { externalEventId: 'a', externalEntityId: 'A' });
    const b = pendingOf(1, { externalEventId: 'b', externalEntityId: 'B' });
    const batch = planNextBatch([a, b], new Set([partitionKeyOf(a.envelope)]), NOW, {
      live: 5,
      backfill: 5,
    });
    expect(batch).toEqual([b]);
  });

  it('holds later offsets behind a head event that is not yet due', () => {
    const head = pendingOf(1, { externalEventId: 'e1' }, { notBefore: '2026-01-01T13:00:00Z' });
    const later = pendingOf(2, { externalEventId: 'e2' });
    expect(planNextBatch([head, later], new Set(), NOW, { live: 5, backfill: 5 })).toEqual([]);
  });

  it('lets live events preempt backfill once the live limit is reached', () => {
    const live = pendingOf(1, { externalEventId: 'l', externalEntityId: 'L', lane: 'live' });
    const backfill = pendingOf(1, {
      externalEventId: 'b',
      externalEntityId: 'B',
      lane: 'backfill',
    });
    expect(planNextBatch([backfill, live], new Set(), NOW, { live: 1, backfill: 5 })).toEqual([
      live,
    ]);
    expect(planNextBatch([backfill, live], new Set(), NOW, { live: 2, backfill: 5 })).toEqual([
      live,
      backfill,
    ]);
  });

  it('orders live candidates by received time then partition key', () => {
    const late = pendingOf(1, {
      externalEventId: 'x',
      externalEntityId: 'A',
      receivedAt: '2026-01-01T10:00:05Z',
    });
    const earlyB = pendingOf(1, { externalEventId: 'y', externalEntityId: 'B' });
    const earlyA = pendingOf(1, { externalEventId: 'z', externalEntityId: 'A2' });
    const batch = planNextBatch([late, earlyB, earlyA], new Set(), NOW, { live: 10, backfill: 0 });
    expect(batch).toEqual([earlyA, earlyB, late]);
  });

  it('detects duplicate events by connector and external event id', () => {
    const one = envelope({ externalEventId: 'e1' });
    const two = envelope({ externalEventId: 'e1', eventType: 'incident.updated' });
    const other = envelope({ externalEventId: 'e2' });
    expect(dedupeKeyOf(one)).toBe(dedupeKeyOf(two));
    expect(dedupeKeyOf(one)).not.toBe(dedupeKeyOf(other));
  });

  it('backs off one second, then two, then dead-letters on the third failure', () => {
    expect(decideFailure(0, 5_000)).toEqual({
      kind: 'retry',
      notBeforeMs: 5_000 + SIGNAL_BACKOFF_BASE_MS,
    });
    expect(decideFailure(1, 5_000)).toEqual({
      kind: 'retry',
      notBeforeMs: 5_000 + 2 * SIGNAL_BACKOFF_BASE_MS,
    });
    expect(decideFailure(2, 5_000)).toEqual({ kind: 'dead_letter' });
  });

  it('stops the committable offset at the first unpersisted offset', () => {
    expect(
      nextCommittableOffset([
        { offset: 3n, persisted: false },
        { offset: 1n, persisted: true },
        { offset: 2n, persisted: true },
        { offset: 4n, persisted: true },
      ]),
    ).toBe(2n);
    expect(nextCommittableOffset([{ offset: 1n, persisted: false }])).toBeNull();
    expect(nextCommittableOffset([])).toBeNull();
  });
});
