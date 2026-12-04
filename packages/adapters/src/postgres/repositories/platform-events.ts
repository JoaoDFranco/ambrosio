// SPDX-License-Identifier: Apache-2.0
/**
 * Read-only PostgreSQL view of the append-only event log. Runs on the app pool inside the
 * caller's transaction. Appends stay in the event sink; this file never writes events.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { EventLogFilter, EventLogRepository, EventRecord } from '@ambrosio/app-platform';
import {
  appError,
  clampLimit,
  decodeCursor,
  encodeCursor,
  err,
  isEventType,
  ok,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { Selectable } from 'kysely';

import type { EventTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import { errOf, isoOf, throwMapped } from './repository-support.js';

type Direction = 'asc' | 'desc';

const SEQ_PATTERN = /^[0-9]{1,19}$/;

function recordOf(row: Selectable<EventTable>): Result<EventRecord> {
  if (!isEventType(row.type)) {
    return err(appError('schema_mismatch', 'stored event type is not a known event type'));
  }
  return ok({
    id: row.id,
    type: row.type,
    aggregate: row.aggregate,
    aggregateId: row.aggregate_id,
    payload: row.payload,
    actor: row.actor,
    occurredAt: isoOf(row.occurred_at),
  });
}

function cursorSeq(cursor: string | null, direction: Direction): Result<string | null> {
  if (cursor === null) {
    return ok(null);
  }
  const decoded = decodeCursor(cursor);
  if (!decoded.ok) {
    return decoded;
  }
  const seq = decoded.value['seq'];
  if (decoded.value['dir'] !== direction || typeof seq !== 'string' || !SEQ_PATTERN.test(seq)) {
    return err(appError('validation_failed', 'cursor does not belong to this listing direction'));
  }
  return ok(seq);
}

/** Kysely implementation of {@link EventLogRepository}. */
export class PgEventLogRepository implements EventLogRepository {
  list(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>> {
    return this.page(tx, filter, cursor, limit, 'asc');
  }

  listNewestFirst(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>> {
    return this.page(tx, filter, cursor, limit, 'desc');
  }

  async after(tx: Tx, afterId: string, limit: number): Promise<Result<readonly EventRecord[]>> {
    try {
      const trx = txOf(tx);
      const anchor = await trx
        .selectFrom('public.event')
        .select('seq')
        .where('id', '=', afterId)
        .executeTakeFirst();
      if (anchor === undefined) {
        return err(appError('not_found', 'event id not found'));
      }
      const rows = await trx
        .selectFrom('public.event')
        .selectAll()
        .where('seq', '>', anchor.seq)
        .orderBy('seq', 'asc')
        .limit(clampLimit(limit))
        .execute();
      const records: EventRecord[] = [];
      for (const row of rows) {
        const record = recordOf(row);
        if (!record.ok) {
          return record;
        }
        records.push(record.value);
      }
      return ok(records);
    } catch (error) {
      return errOf(error);
    }
  }

  async headId(tx: Tx): Promise<string | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.event')
        .select('id')
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row?.id ?? null;
    } catch (error) {
      return throwMapped(error);
    }
  }

  async exists(tx: Tx, id: string): Promise<boolean> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.event')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      return row !== undefined;
    } catch (error) {
      return throwMapped(error);
    }
  }

  private async page(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
    direction: Direction,
  ): Promise<Result<Page<EventRecord>>> {
    const position = cursorSeq(cursor, direction);
    if (!position.ok) {
      return position;
    }
    const size = clampLimit(limit);
    try {
      let query = txOf(tx).selectFrom('public.event').selectAll();
      if (filter.aggregate !== undefined) {
        query = query.where('aggregate', '=', filter.aggregate);
      }
      if (filter.aggregateId !== undefined) {
        query = query.where('aggregate_id', '=', filter.aggregateId);
      }
      if (filter.types !== undefined) {
        if (filter.types.length === 0) {
          return ok({ items: [], nextCursor: null });
        }
        query = query.where('type', 'in', [...filter.types]);
      }
      if (position.value !== null) {
        query = query.where('seq', direction === 'asc' ? '>' : '<', position.value);
      }
      const rows = await query
        .orderBy('seq', direction)
        .limit(size + 1)
        .execute();
      const visible = rows.slice(0, size);
      const items: EventRecord[] = [];
      for (const row of visible) {
        const record = recordOf(row);
        if (!record.ok) {
          return record;
        }
        items.push(record.value);
      }
      const last = visible.at(-1);
      const nextCursor =
        rows.length > size && last !== undefined
          ? encodeCursor({ dir: direction, seq: last.seq })
          : null;
      return ok({ items, nextCursor });
    } catch (error) {
      return errOf(error);
    }
  }
}
