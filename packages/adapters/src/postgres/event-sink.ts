// SPDX-License-Identifier: Apache-2.0
/**
 * Append-only domain event persistence in the same transaction as state writes.
 * Platform event table and transactional outbox.
 */

import {
  CanonicalJsonError,
  canonicalJson,
  EVENT_TYPES,
  invariant,
  isEventType,
  type DomainEvent,
  type IdGenerator,
} from '@ambrosio/kernel';
import type { EventSink } from '@ambrosio/app-kit';
import type { Tx } from '@ambrosio/app-kit';
import { sql, type Kysely, type Insertable, type Transaction } from 'kysely';

import type { Database, EventTable } from './db-types.js';
import { txOf } from './unit-of-work.js';

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

function validateEvent(event: DomainEvent): void {
  invariant(isEventType(event.type) && EVENT_TYPE_SET.has(event.type), 'unknown event type');
  try {
    canonicalJson(event.payload);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      invariant(false, `event payload is not canonical JSON: ${error.reason}`);
    }
    throw error;
  }
}

/** Maps a domain event to a row for insert; exported for compile-time SQL tests. */
export function toEventRow(id: string, event: DomainEvent): Insertable<EventTable> {
  const payloadText = canonicalJson(event.payload);
  return {
    id,
    type: event.type,
    aggregate: event.aggregate,
    aggregate_id: event.aggregateId,
    payload: sql`${payloadText}::jsonb` as unknown as EventTable['payload'],
    actor: event.actor,
    occurred_at: event.occurredAt,
    workspace_id: null,
  };
}

/** Compiles the batched insert for tests and diagnostics. */
export function compileEventInsert(
  db: Kysely<Database> | Transaction<Database>,
  rows: readonly Insertable<EventTable>[],
): { sql: string; parameters: readonly unknown[] } {
  if (rows.length === 0) {
    return { sql: '', parameters: [] };
  }
  const compiled = db
    .insertInto('public.event')
    .values([...rows])
    .compile();
  return { sql: compiled.sql, parameters: compiled.parameters };
}

/** Persists domain events through the active unit-of-work transaction. */
export class PgEventSink implements EventSink {
  private readonly ids: IdGenerator;

  constructor(ids: IdGenerator) {
    this.ids = ids;
  }

  async append(tx: Tx, events: readonly DomainEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    for (const event of events) {
      validateEvent(event);
    }
    const trx = txOf(tx);
    const rows = events.map((event) => toEventRow(this.ids.next(), event));
    await trx.insertInto('public.event').values(rows).execute();
  }
}
