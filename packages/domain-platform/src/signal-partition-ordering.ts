// SPDX-License-Identifier: Apache-2.0
// Per-partition ordering, dedupe keys, live-over-backfill lanes and the retry-then-dead-letter rule.

import type { Iso8601, SignalEnvelope } from '@ambrosio/schemas';

export const SIGNAL_MAX_ATTEMPTS = 3;
export const SIGNAL_BACKOFF_BASE_MS = 1_000;

/** Events sharing a partition key are processed strictly in offset order. */
export function partitionKeyOf(
  e: Pick<SignalEnvelope, 'connectorId' | 'externalEntityId'>,
): string {
  return `${e.connectorId}:${e.externalEntityId}`;
}

/** Two envelopes with the same dedupe key are the same external event. */
export function dedupeKeyOf(e: Pick<SignalEnvelope, 'connectorId' | 'externalEventId'>): string {
  return `${e.connectorId}:${e.externalEventId}`;
}

export interface PendingSignal {
  readonly envelope: SignalEnvelope;
  readonly offset: bigint;
  readonly attempts: number;
  readonly notBefore?: Iso8601;
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function compareBySchedule(left: PendingSignal, right: PendingSignal): number {
  const byReceived = Date.parse(left.envelope.receivedAt) - Date.parse(right.envelope.receivedAt);
  if (byReceived !== 0) {
    return byReceived < 0 ? -1 : 1;
  }
  return compareText(partitionKeyOf(left.envelope), partitionKeyOf(right.envelope));
}

/**
 * Picks the next batch: at most one event per partition (the lowest pending offset), live before
 * backfill. A head event that is not yet due holds back every later offset of its partition.
 */
export function planNextBatch(
  pending: readonly PendingSignal[],
  inFlightPartitions: ReadonlySet<string>,
  nowIso: Iso8601,
  limits: { live: number; backfill: number },
): readonly PendingSignal[] {
  const heads = new Map<string, PendingSignal>();
  for (const entry of pending) {
    const key = partitionKeyOf(entry.envelope);
    const current = heads.get(key);
    if (current === undefined || entry.offset < current.offset) {
      heads.set(key, entry);
    }
  }
  const nowMs = Date.parse(nowIso);
  const live: PendingSignal[] = [];
  const backfill: PendingSignal[] = [];
  for (const [key, head] of heads) {
    if (inFlightPartitions.has(key)) {
      continue;
    }
    if (head.notBefore !== undefined && Date.parse(head.notBefore) > nowMs) {
      continue;
    }
    if (head.envelope.lane === 'live') {
      live.push(head);
    } else {
      backfill.push(head);
    }
  }
  live.sort(compareBySchedule);
  backfill.sort(compareBySchedule);
  const chosenLive = live.slice(0, Math.max(0, limits.live));
  const chosenBackfill =
    live.length < limits.live ? backfill.slice(0, Math.max(0, limits.backfill)) : [];
  return [...chosenLive, ...chosenBackfill];
}

/** Retry with exponential backoff; the final failed attempt moves the event to the dead letters. */
export function decideFailure(
  attemptsSoFar: number,
  nowMs: number,
): { kind: 'retry'; notBeforeMs: number } | { kind: 'dead_letter' } {
  if (attemptsSoFar + 1 >= SIGNAL_MAX_ATTEMPTS) {
    return { kind: 'dead_letter' };
  }
  return { kind: 'retry', notBeforeMs: nowMs + SIGNAL_BACKOFF_BASE_MS * 2 ** attemptsSoFar };
}

/** Highest offset below the first unpersisted one; null when nothing may be committed yet. */
export function nextCommittableOffset(
  partitionOffsets: readonly { offset: bigint; persisted: boolean }[],
): bigint | null {
  const sorted = [...partitionOffsets].sort((a, b) =>
    a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0,
  );
  let committable: bigint | null = null;
  for (const entry of sorted) {
    if (!entry.persisted) {
      break;
    }
    committable = entry.offset;
  }
  return committable;
}
