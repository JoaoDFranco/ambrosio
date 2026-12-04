// SPDX-License-Identifier: Apache-2.0
// Signal bus: outbound-only intake, dedupe, per-partition ordering, retries and dead letters.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  decideFailure,
  nextCommittableOffset,
  partitionKeyOf,
  planNextBatch,
  SIGNAL_MAX_ATTEMPTS,
  type Job,
} from '@ambrosio/domain-platform';
import {
  appError,
  err,
  isErr,
  ok,
  toIso,
  type ErrorCode,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { SignalEnvelopeSchema, type SignalEnvelope } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type { JobHandler } from './jobs';
import type {
  ConsumedItem,
  SignalConsumerPort,
  SignalEventStore,
  SignalTriageHandler,
} from './ports/signal-consumer-port';

export const SIGNAL_POLL_BATCH = 100;
export const SIGNAL_LANE_LIMITS = { live: 16, backfill: 4 } as const;
const PENDING_SCAN_LIMIT = 1_000;

interface SignalBusPorts {
  readonly consumers: readonly SignalConsumerPort[];
  readonly store: SignalEventStore;
  readonly triage: SignalTriageHandler;
}

type Rejection = { readonly item: ConsumedItem; readonly code: ErrorCode; readonly detail: string };

function topicGlobMatches(glob: string, topic: string): boolean {
  let source = '';
  for (const char of glob) {
    source += char === '*' ? '[\\s\\S]*' : char.replace(/[.*+?^${}()|[\]\\\-/]/g, '\\$&');
  }
  return new RegExp(`^${source}$`).test(topic);
}

function externalEventIdOf(raw: unknown): string {
  if (typeof raw === 'object' && raw !== null && 'externalEventId' in raw) {
    const value = raw.externalEventId;
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return 'unknown';
}

export class SignalBusService {
  private readonly deps: AppDeps;
  private readonly ports: SignalBusPorts;

  constructor(deps: AppDeps, ports: SignalBusPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async consumeOnce(
    ctx: UseCaseContext,
    input: { signal?: AbortSignal },
  ): Promise<Result<{ inserted: number; duplicates: number; invalid: number }>> {
    if (!this.deps.toggles.isOn('signals.enabled')) {
      return err(appError('toggle_off', 'Signal consumption is switched off.'));
    }
    const totals = { inserted: 0, duplicates: 0, invalid: 0 };
    for (const consumer of this.ports.consumers) {
      if (input.signal?.aborted === true) {
        break;
      }
      const polled = await consumer.poll({
        maxItems: SIGNAL_POLL_BATCH,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (isErr(polled)) {
        this.deps.logger.warn('signal poll failed', {
          connectorId: consumer.connectorId,
          code: polled.error.code,
        });
        continue;
      }
      const stored = await this.persistBatch(ctx, consumer, polled.value.items);
      if (isErr(stored)) {
        return stored;
      }
      totals.inserted += stored.value.inserted;
      totals.duplicates += stored.value.duplicates;
      totals.invalid += stored.value.invalid;
      const committed = await this.commitOffsets(consumer, polled.value.items);
      if (isErr(committed)) {
        return committed;
      }
    }
    return ok(totals);
  }

  async processOnce(
    ctx: UseCaseContext,
  ): Promise<Result<{ processed: number; retried: number; deadLettered: number }>> {
    const now = toIso(this.deps.clock.now());
    const pending = await this.deps.uow.read((tx) =>
      this.ports.store.pending(tx, { limit: PENDING_SCAN_LIMIT }),
    );
    if (isErr(pending)) {
      return pending;
    }
    const batch = planNextBatch(pending.value, new Set<string>(), now, SIGNAL_LANE_LIMITS);
    const counts = { processed: 0, retried: 0, deadLettered: 0 };
    const rows = batch.flatMap((entry) => pending.value.filter((candidate) => candidate === entry));
    for (const row of rows) {
      const outcome = await this.ports.triage.handle(ctx, {
        id: row.id,
        envelope: row.envelope,
        offset: row.offset,
      });
      if (outcome.ok) {
        const marked = await this.deps.uow.run((tx) =>
          this.ports.store.markProcessed(tx, row.id, outcome.value),
        );
        if (isErr(marked)) {
          return marked;
        }
        counts.processed += 1;
        continue;
      }
      const failed = await this.recordFailure(row, outcome.error.code);
      if (isErr(failed)) {
        return failed;
      }
      if (failed.value === 'retry') {
        counts.retried += 1;
      } else {
        counts.deadLettered += 1;
      }
    }
    return ok(counts);
  }

  async replayDeadLetters(
    _ctx: UseCaseContext,
    input: { ids: readonly string[] | 'all' },
  ): Promise<Result<{ requeued: number }>> {
    const at = toIso(this.deps.clock.now());
    const requeued = await this.deps.uow.run((tx) =>
      this.ports.store.replay(tx, { ids: input.ids, at }),
    );
    if (isErr(requeued)) {
      return requeued;
    }
    return ok({ requeued: requeued.value });
  }

  async status(ctx: UseCaseContext): Promise<
    Result<
      readonly {
        connectorId: string;
        committed: string | null;
        pending: number;
        deadLettered: number;
      }[]
    >
  > {
    void ctx;
    const rows: {
      connectorId: string;
      committed: string | null;
      pending: number;
      deadLettered: number;
    }[] = [];
    for (const consumer of this.ports.consumers) {
      const status = await this.deps.uow.read((tx) =>
        this.ports.store.status(tx, consumer.connectorId),
      );
      if (isErr(status)) {
        return status;
      }
      rows.push({ connectorId: consumer.connectorId, ...status.value });
    }
    return ok(rows);
  }

  private classify(
    consumer: SignalConsumerPort,
    item: ConsumedItem,
    allowlist: readonly string[],
  ): { envelope: SignalEnvelope } | Rejection {
    if (!Value.Check(SignalEnvelopeSchema, item.envelope)) {
      return { item, code: 'schema_mismatch', detail: 'Envelope does not match its schema.' };
    }
    const envelope: SignalEnvelope = item.envelope;
    if (envelope.connectorId !== consumer.connectorId) {
      return { item, code: 'schema_mismatch', detail: 'Envelope names a different connector.' };
    }
    if (envelope.classification === 'restricted') {
      return { item, code: 'forbidden', detail: 'Restricted content is never stored.' };
    }
    if (
      envelope.connectorKind === 'kafka' &&
      !allowlist.some((glob) => topicGlobMatches(glob, envelope.topicOrChannel))
    ) {
      return { item, code: 'forbidden', detail: 'Topic is not on the allowlist.' };
    }
    return { envelope };
  }

  private async persistBatch(
    ctx: UseCaseContext,
    consumer: SignalConsumerPort,
    items: readonly ConsumedItem[],
  ): Promise<Result<{ inserted: number; duplicates: number; invalid: number }>> {
    const allowlist = this.deps.settings.get('signals.kafka.topicAllowlist');
    const policy = this.deps.settings.get('signals.defaultPolicy');
    return this.deps.uow.run(async (tx) => {
      const now = toIso(this.deps.clock.now());
      const totals = { inserted: 0, duplicates: 0, invalid: 0 };
      for (const item of items) {
        const verdict = this.classify(consumer, item, allowlist);
        if ('code' in verdict) {
          const written = await this.ports.store.deadLetter(
            tx,
            {
              id: this.deps.ids.next(),
              kind: 'signal',
              connectorId: consumer.connectorId,
              externalEventId: externalEventIdOf(item.envelope),
              attempts: SIGNAL_MAX_ATTEMPTS,
              lastError: `${verdict.code}: ${verdict.detail}`,
              firstFailedAt: now,
              lastFailedAt: now,
            },
            { connectorId: consumer.connectorId, partition: item.partition, offset: item.offset },
          );
          if (isErr(written)) {
            return written;
          }
          totals.invalid += 1;
          continue;
        }
        const { envelope } = verdict;
        const id = this.deps.ids.next();
        const inserted = await this.ports.store.insertIfNew(tx, {
          id,
          envelope,
          partitionKey: partitionKeyOf(envelope),
          sourcePartition: item.partition,
          offset: item.offset,
          lane: envelope.lane,
          receivedAt: now,
        });
        if (isErr(inserted)) {
          return inserted;
        }
        if (inserted.value === 'duplicate') {
          totals.duplicates += 1;
          continue;
        }
        totals.inserted += 1;
        await this.deps.events.append(tx, [
          {
            type: 'signal.received',
            aggregate: 'signal',
            aggregateId: id,
            payload: {
              workspaceId: ctx.workspaceId,
              signalId: id,
              kind: envelope.connectorKind,
              policy,
            },
            actor: ctx.actor,
            occurredAt: now,
          },
        ]);
      }
      return ok(totals);
    });
  }

  private async commitOffsets(
    consumer: SignalConsumerPort,
    items: readonly ConsumedItem[],
  ): Promise<Result<void>> {
    const partitions = [...new Set(items.map((item) => item.partition))];
    for (const partition of partitions) {
      const known = await this.deps.uow.read((tx) =>
        this.ports.store.offsets(tx, consumer.connectorId, partition),
      );
      if (isErr(known)) {
        return known;
      }
      const offset = nextCommittableOffset(known.value);
      if (offset === null) {
        continue;
      }
      const committed = await consumer.commit({ partition, offset });
      if (isErr(committed)) {
        this.deps.logger.warn('signal offset commit failed; retrying on the next poll', {
          connectorId: consumer.connectorId,
          partition,
          code: committed.error.code,
        });
        continue;
      }
      const saved = await this.deps.uow.run((tx) =>
        this.ports.store.saveCommittedOffset(tx, {
          connectorId: consumer.connectorId,
          partition,
          offset: offset.toString(),
          committedAt: toIso(this.deps.clock.now()),
        }),
      );
      if (isErr(saved)) {
        return saved;
      }
    }
    return ok(undefined);
  }

  private async recordFailure(
    row: { id: string; envelope: SignalEnvelope; attempts: number; firstFailedAt?: Iso8601 },
    code: ErrorCode,
  ): Promise<Result<'retry' | 'dead_letter'>> {
    const nowDate = this.deps.clock.now();
    const now = toIso(nowDate);
    const decision = decideFailure(row.attempts, nowDate.getTime());
    const attempts = row.attempts + 1;
    const firstFailedAt = row.firstFailedAt ?? now;
    const written = await this.deps.uow.run((tx) => {
      if (decision.kind === 'retry') {
        return this.ports.store.recordAttempt(tx, {
          eventId: row.id,
          attempts,
          notBefore: toIso(new Date(decision.notBeforeMs)),
          lastError: code,
          firstFailedAt,
        });
      }
      return this.ports.store.deadLetter(tx, {
        id: row.id,
        kind: 'signal',
        connectorId: row.envelope.connectorId,
        externalEventId: row.envelope.externalEventId,
        attempts,
        lastError: code,
        firstFailedAt,
        lastFailedAt: now,
      });
    });
    if (isErr(written)) {
      return written;
    }
    return ok(decision.kind);
  }
}

/** Adapts the bus to the job runner: one intake pass followed by one processing pass. */
export function signalConsumeJobHandler(service: SignalBusService): JobHandler {
  return async (_job: Job, ctx: UseCaseContext): Promise<Result<void>> => {
    const consumed = await service.consumeOnce(ctx, {});
    if (isErr(consumed)) {
      return consumed;
    }
    const processed = await service.processOnce(ctx);
    if (isErr(processed)) {
      return processed;
    }
    return ok(undefined);
  };
}
