// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL signal event store. Runs on the ingest pool inside the caller's transaction. Events
 * are deduplicated on the connector and its event id, offsets only move forward, and a signal
 * that failed three times (or arrived malformed) lands in the dead-letter table.
 *
 * The event table has no column for the first-failure time, so the failure marker in `last_error`
 * is a small JSON text. A dead letter written for an envelope that never became an event keeps its
 * source partition and offset in a suffix of `last_error`, which is how the offset commit knows the
 * position is accounted for.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  SignalConnectorStatus,
  SignalDisposition,
  SignalEventRow,
  SignalEventStore,
  StoredPendingSignal,
} from '@ambrosio/app-platform';
import { appError, err, ok, type ErrorCode, type Iso8601, type Result } from '@ambrosio/kernel';
import {
  SignalEnvelopeSchema,
  type SignalConsumerOffset,
  type SignalDlqRecord,
  type SignalEnvelope,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql, type Selectable } from 'kysely';

import type { WorkSignalDlqTable, WorkSignalEventTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import { errOf, isoOf, jsonbOf } from './repository-support.js';

/** Failures after which a signal is dead-lettered; the table CHECK enforces the same floor. */
const MIN_DLQ_ATTEMPTS = 3;
const ORIGIN_MARKER = ' @origin ';

const DISPOSITION_TO_COLUMN: Readonly<
  Record<
    Exclude<SignalDisposition, 'dead_lettered'>,
    NonNullable<WorkSignalEventTable['disposition']>
  >
> = {
  ignored: 'ignored',
  ingested: 'ingest_only',
  notified: 'ask_now',
  prestaged: 'queued_draft',
};

type EventRow = Selectable<WorkSignalEventTable>;
type DlqRow = Selectable<WorkSignalDlqTable>;

function envelopeOf(row: EventRow): Result<SignalEnvelope> {
  const candidate = {
    connectorId: row.connector_id,
    connectorKind: row.connector_kind,
    externalEventId: row.external_event_id,
    externalEntityId: row.external_entity_id,
    topicOrChannel: row.topic_or_chan,
    eventType: row.event_type,
    ...(row.severity === null ? {} : { severity: row.severity }),
    ...(row.service_tag === null ? {} : { serviceTag: row.service_tag }),
    ...(row.repo_slug === null ? {} : { repoSlug: row.repo_slug }),
    senderIsBot: row.sender_is_bot,
    lane: row.lane,
    occurredAt: isoOf(row.occurred_at),
    receivedAt: isoOf(row.received_at),
    payload: row.payload,
    classification: row.classification,
  };
  if (!Value.Check(SignalEnvelopeSchema, candidate)) {
    return err(appError('schema_mismatch', 'stored signal event does not match its schema'));
  }
  return ok(candidate);
}

function failureMarker(code: ErrorCode, firstFailedAt: Iso8601): string {
  return JSON.stringify({ code, firstFailedAt });
}

function firstFailedAtOf(lastError: string | null): Iso8601 | undefined {
  if (lastError === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(lastError);
    if (typeof parsed === 'object' && parsed !== null) {
      const value = (parsed as { firstFailedAt?: unknown }).firstFailedAt;
      return typeof value === 'string' ? value : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function splitOrigin(lastError: string): {
  readonly message: string;
  readonly origin: { readonly partition: string; readonly offset: bigint } | null;
} {
  const at = lastError.lastIndexOf(ORIGIN_MARKER);
  if (at === -1) {
    return { message: lastError, origin: null };
  }
  try {
    const parsed: unknown = JSON.parse(lastError.slice(at + ORIGIN_MARKER.length));
    if (typeof parsed === 'object' && parsed !== null) {
      const partition = (parsed as { partition?: unknown }).partition;
      const offset = (parsed as { offset?: unknown }).offset;
      if (typeof partition === 'string' && typeof offset === 'string' && /^[0-9]+$/.test(offset)) {
        return { message: lastError.slice(0, at), origin: { partition, offset: BigInt(offset) } };
      }
    }
  } catch {
    return { message: lastError, origin: null };
  }
  return { message: lastError, origin: null };
}

function dlqRecordOf(row: DlqRow): SignalDlqRecord {
  return {
    id: row.id,
    kind: 'signal',
    connectorId: row.connector_id,
    externalEventId: row.external_event_id,
    attempts: row.attempts,
    lastError: splitOrigin(row.last_error).message,
    firstFailedAt: isoOf(row.first_failed_at),
    lastFailedAt: isoOf(row.last_failed_at),
    ...(row.replayed_at === null ? {} : { replayedAt: isoOf(row.replayed_at) }),
  };
}

export interface SignalDlqFilter {
  readonly connectorId?: string;
  readonly includeReplayed?: boolean;
  readonly limit?: number;
}

/** Kysely implementation of {@link SignalEventStore}; wire it with the ingest pool. */
export class PgSignalEventsRepository implements SignalEventStore {
  async insertIfNew(tx: Tx, row: SignalEventRow): Promise<Result<'inserted' | 'duplicate'>> {
    const payload = jsonbOf<WorkSignalEventTable['payload']>(row.envelope.payload ?? null);
    if (!payload.ok) {
      return payload;
    }
    const envelope = row.envelope;
    try {
      const inserted = await txOf(tx)
        .insertInto('work.signal_event')
        .values({
          id: row.id,
          connector_id: envelope.connectorId,
          connector_kind: envelope.connectorKind,
          external_event_id: envelope.externalEventId,
          external_entity_id: envelope.externalEntityId,
          partition_key: row.partitionKey,
          topic_or_chan: envelope.topicOrChannel,
          partition_id: row.sourcePartition,
          source_offset: row.offset,
          event_type: envelope.eventType,
          severity: envelope.severity ?? null,
          service_tag: envelope.serviceTag ?? null,
          repo_slug: envelope.repoSlug ?? null,
          sender_is_bot: envelope.senderIsBot,
          lane: row.lane,
          classification: envelope.classification,
          payload: payload.value,
          occurred_at: envelope.occurredAt,
          received_at: row.receivedAt,
        })
        .onConflict((conflict) =>
          conflict.columns(['connector_id', 'external_event_id']).doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      return ok(inserted === undefined ? 'duplicate' : 'inserted');
    } catch (error) {
      return errOf(error);
    }
  }

  async pending(tx: Tx, input: { limit: number }): Promise<Result<readonly StoredPendingSignal[]>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('work.signal_event')
        .selectAll()
        .where('processed_at', 'is', null)
        .orderBy('seq', 'asc')
        .limit(Math.max(1, Math.floor(input.limit)))
        .execute();
      const signals: StoredPendingSignal[] = [];
      for (const row of rows) {
        const envelope = envelopeOf(row);
        if (!envelope.ok) {
          return envelope;
        }
        const firstFailedAt = firstFailedAtOf(row.last_error);
        signals.push({
          id: row.id,
          envelope: envelope.value,
          offset: BigInt(row.source_offset),
          attempts: row.attempts,
          ...(row.not_before === null ? {} : { notBefore: isoOf(row.not_before) }),
          ...(firstFailedAt === undefined ? {} : { firstFailedAt }),
        });
      }
      return ok(signals);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Locks the oldest pending event of each partition key in one lane, skipping rows another
   * session holds. The backfill lane yields nothing while a live event is waiting.
   */
  async nextBatch(
    tx: Tx,
    lane: 'live' | 'backfill',
    limit: number,
  ): Promise<Result<readonly SignalEventRow[]>> {
    try {
      const trx = txOf(tx);
      if (lane === 'backfill') {
        const live = await trx
          .selectFrom('work.signal_event')
          .select('id')
          .where('processed_at', 'is', null)
          .where('lane', '=', 'live')
          .limit(1)
          .executeTakeFirst();
        if (live !== undefined) {
          return ok([]);
        }
      }
      const rows = await trx
        .selectFrom('work.signal_event')
        .selectAll()
        .where('processed_at', 'is', null)
        .where('lane', '=', lane)
        .where(sql<boolean>`(not_before is null or not_before <= now())`)
        .where(
          sql<boolean>`seq in (
            select min(head.seq) from work.signal_event head
            where head.processed_at is null group by head.partition_key
          )`,
        )
        .orderBy('seq', 'asc')
        .limit(Math.max(1, Math.floor(limit)))
        .forUpdate()
        .skipLocked()
        .execute();
      const batch: SignalEventRow[] = [];
      for (const row of rows) {
        const envelope = envelopeOf(row);
        if (!envelope.ok) {
          return envelope;
        }
        batch.push({
          id: row.id,
          envelope: envelope.value,
          partitionKey: row.partition_key,
          sourcePartition: row.partition_id,
          offset: BigInt(row.source_offset),
          lane: row.lane,
          receivedAt: isoOf(row.received_at),
        });
      }
      return ok(batch);
    } catch (error) {
      return errOf(error);
    }
  }

  async markProcessed(
    tx: Tx,
    eventId: string,
    disposition: SignalDisposition,
  ): Promise<Result<void>> {
    try {
      const updated = await txOf(tx)
        .updateTable('work.signal_event')
        .set({
          processed_at: new Date(),
          disposition: disposition === 'dead_lettered' ? null : DISPOSITION_TO_COLUMN[disposition],
        })
        .where('id', '=', eventId)
        .returning('id')
        .executeTakeFirst();
      return updated === undefined
        ? err(appError('not_found', 'signal event not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async recordAttempt(
    tx: Tx,
    input: {
      eventId: string;
      attempts: number;
      notBefore: Iso8601;
      lastError: ErrorCode;
      firstFailedAt: Iso8601;
    },
  ): Promise<Result<void>> {
    try {
      const updated = await txOf(tx)
        .updateTable('work.signal_event')
        .set({
          attempts: input.attempts,
          not_before: input.notBefore,
          last_error: failureMarker(input.lastError, input.firstFailedAt),
        })
        .where('id', '=', input.eventId)
        .returning('id')
        .executeTakeFirst();
      return updated === undefined
        ? err(appError('not_found', 'signal event not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async deadLetter(
    tx: Tx,
    row: SignalDlqRecord,
    origin?: { connectorId: string; partition: string; offset: bigint },
  ): Promise<Result<void>> {
    if (row.attempts < MIN_DLQ_ATTEMPTS) {
      return err(
        appError('validation_failed', `a dead letter needs at least ${MIN_DLQ_ATTEMPTS} attempts`),
      );
    }
    const lastError =
      origin === undefined
        ? row.lastError
        : `${row.lastError}${ORIGIN_MARKER}${JSON.stringify({
            partition: origin.partition,
            offset: origin.offset.toString(),
          })}`;
    try {
      const trx = txOf(tx);
      await trx
        .insertInto('work.signal_dlq')
        .values({
          id: row.id,
          connector_id: row.connectorId,
          external_event_id: row.externalEventId,
          attempts: row.attempts,
          last_error: lastError,
          first_failed_at: row.firstFailedAt,
          last_failed_at: row.lastFailedAt,
          replayed_at: row.replayedAt ?? null,
        })
        .execute();
      if (origin === undefined) {
        await trx
          .updateTable('work.signal_event')
          .set({
            attempts: row.attempts,
            processed_at: row.lastFailedAt,
            disposition: null,
            last_error: row.lastError,
          })
          .where('id', '=', row.id)
          .execute();
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Re-queues dead-lettered events and stamps their dead letters as replayed. */
  async replay(
    tx: Tx,
    input: { ids: readonly string[] | 'all'; at: Iso8601 },
  ): Promise<Result<number>> {
    try {
      const trx = txOf(tx);
      let query = trx
        .updateTable('work.signal_dlq')
        .set({ replayed_at: input.at })
        .where('replayed_at', 'is', null);
      if (input.ids !== 'all') {
        if (input.ids.length === 0) {
          return ok(0);
        }
        query = query.where('id', 'in', [...input.ids]);
      }
      const stamped = await query.returning('id').execute();
      if (stamped.length === 0) {
        return ok(0);
      }
      const requeued = await trx
        .updateTable('work.signal_event')
        .set({ processed_at: null, attempts: 0, not_before: null, last_error: null })
        .where(
          'id',
          'in',
          stamped.map((entry) => entry.id),
        )
        .where('processed_at', 'is not', null)
        .where('disposition', 'is', null)
        .returning('id')
        .execute();
      return ok(requeued.length);
    } catch (error) {
      return errOf(error);
    }
  }

  async listDlq(tx: Tx, filter: SignalDlqFilter): Promise<Result<readonly SignalDlqRecord[]>> {
    try {
      let query = txOf(tx).selectFrom('work.signal_dlq').selectAll();
      if (filter.connectorId !== undefined) {
        query = query.where('connector_id', '=', filter.connectorId);
      }
      if (filter.includeReplayed !== true) {
        query = query.where('replayed_at', 'is', null);
      }
      const rows = await query
        .orderBy('last_failed_at', 'desc')
        .orderBy('id', 'asc')
        .limit(Math.max(1, Math.floor(filter.limit ?? 100)))
        .execute();
      return ok(rows.map(dlqRecordOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Persisted events and dead letters that carry a source offset in one partition. */
  async offsets(
    tx: Tx,
    connectorId: string,
    partition: string,
  ): Promise<Result<readonly { offset: bigint; persisted: boolean }[]>> {
    try {
      const trx = txOf(tx);
      const events = await trx
        .selectFrom('work.signal_event')
        .select('source_offset')
        .where('connector_id', '=', connectorId)
        .where('partition_id', '=', partition)
        .execute();
      const letters = await trx
        .selectFrom('work.signal_dlq')
        .select('last_error')
        .where('connector_id', '=', connectorId)
        .where('last_error', 'like', `%${ORIGIN_MARKER}%`)
        .execute();
      const seen = new Map<string, bigint>();
      for (const event of events) {
        seen.set(String(event.source_offset), BigInt(event.source_offset));
      }
      for (const letter of letters) {
        const { origin } = splitOrigin(letter.last_error);
        if (origin !== null && origin.partition === partition) {
          seen.set(origin.offset.toString(), origin.offset);
        }
      }
      return ok([...seen.values()].map((offset) => ({ offset, persisted: true })));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Upserts the committed offset; a lower offset never replaces a higher one. */
  async saveCommittedOffset(tx: Tx, row: SignalConsumerOffset): Promise<Result<void>> {
    try {
      const trx = txOf(tx);
      const topic = await trx
        .selectFrom('work.signal_event')
        .select('topic_or_chan')
        .where('connector_id', '=', row.connectorId)
        .where('partition_id', '=', row.partition)
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      await trx
        .insertInto('work.signal_consumer_offset')
        .values({
          connector_id: row.connectorId,
          topic_or_chan: topic?.topic_or_chan ?? row.partition,
          partition_id: row.partition,
          last_offset: row.offset,
          committed_at: row.committedAt,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['connector_id', 'topic_or_chan', 'partition_id'])
            .doUpdateSet((builder) => ({
              last_offset: builder.ref('excluded.last_offset'),
              committed_at: builder.ref('excluded.committed_at'),
            }))
            .where(
              'work.signal_consumer_offset.last_offset',
              '<',
              sql<string>`excluded.last_offset`,
            ),
        )
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async status(tx: Tx, connectorId: string): Promise<Result<SignalConnectorStatus>> {
    try {
      const trx = txOf(tx);
      const committed = await trx
        .selectFrom('work.signal_consumer_offset')
        .select(sql<string | null>`max(last_offset)::text`.as('highest'))
        .where('connector_id', '=', connectorId)
        .executeTakeFirstOrThrow();
      const pending = await trx
        .selectFrom('work.signal_event')
        .select((builder) => builder.fn.countAll<string>().as('total'))
        .where('connector_id', '=', connectorId)
        .where('processed_at', 'is', null)
        .executeTakeFirstOrThrow();
      const dead = await trx
        .selectFrom('work.signal_dlq')
        .select((builder) => builder.fn.countAll<string>().as('total'))
        .where('connector_id', '=', connectorId)
        .where('replayed_at', 'is', null)
        .executeTakeFirstOrThrow();
      return ok({
        committed: committed.highest,
        pending: Number(pending.total),
        deadLettered: Number(dead.total),
      });
    } catch (error) {
      return errOf(error);
    }
  }
}
