// SPDX-License-Identifier: Apache-2.0
// In-memory approval and event-log repositories for deterministic tests.

import type { Tx } from '@ambrosio/app-kit';
import {
  appError,
  decodeCursor,
  encodeCursor,
  type DomainEvent,
  type Iso8601,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';

import type {
  ApprovalPreview,
  ApprovalRecord,
  ApprovalRepository,
  PersistedApprovalToken,
} from '../ports/approvals';
import type { EventLogFilter, EventLogRepository, EventRecord } from '../ports/events';

export class InMemoryApprovalRepository implements ApprovalRepository {
  private readonly rows = new Map<string, ApprovalRecord>();

  insert(tx: Tx, token: PersistedApprovalToken, preview: ApprovalPreview): Promise<void> {
    void tx;
    this.rows.set(token.id, { token, preview });
    return Promise.resolve();
  }

  findById(tx: Tx, id: string): Promise<ApprovalRecord | null> {
    void tx;
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findForUpdate(tx: Tx, id: string): Promise<ApprovalRecord | null> {
    return this.findById(tx, id);
  }

  markConsumed(tx: Tx, id: string, consumedAt: Iso8601): Promise<boolean> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined || row.token.status !== 'issued') {
      return Promise.resolve(false);
    }
    this.rows.set(id, {
      ...row,
      token: {
        ...row.token,
        status: 'consumed',
        consumedAt,
      },
    });
    return Promise.resolve(true);
  }

  markExpired(tx: Tx, id: string): Promise<void> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined || row.token.status !== 'issued') {
      return Promise.resolve();
    }
    this.rows.set(id, {
      ...row,
      token: {
        ...row.token,
        status: 'expired',
      },
    });
    return Promise.resolve();
  }
}

type SortDirection = 'asc' | 'desc';

/** Event log kept in append order; the array index is the sequence number. */
export class InMemoryEventLogRepository implements EventLogRepository {
  private readonly records: EventRecord[] = [];

  /** Appends a domain event and returns the persisted record (tests only). */
  append(tx: Tx, id: string, event: DomainEvent): EventRecord {
    void tx;
    const record: EventRecord = { id, ...event };
    this.records.push(record);
    return record;
  }

  all(): readonly EventRecord[] {
    return this.records;
  }

  list(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>> {
    void tx;
    return Promise.resolve(this.page(filter, cursor, limit, 'asc'));
  }

  listNewestFirst(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>> {
    void tx;
    return Promise.resolve(this.page(filter, cursor, limit, 'desc'));
  }

  after(tx: Tx, afterId: string, limit: number): Promise<Result<readonly EventRecord[]>> {
    void tx;
    const index = this.records.findIndex((record) => record.id === afterId);
    if (index === -1) {
      return Promise.resolve(err(appError('not_found', 'event id not found')));
    }
    return Promise.resolve(ok(this.records.slice(index + 1, index + 1 + limit)));
  }

  headId(tx: Tx): Promise<string | null> {
    void tx;
    const last = this.records.at(-1);
    return Promise.resolve(last?.id ?? null);
  }

  exists(tx: Tx, id: string): Promise<boolean> {
    void tx;
    return Promise.resolve(this.records.some((record) => record.id === id));
  }

  private page(
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
    direction: SortDirection,
  ): Result<Page<EventRecord>> {
    let entries = this.records
      .map((record, seq) => ({ record, seq }))
      .filter((entry) => matchesFilter(entry.record, filter));
    if (direction === 'desc') {
      entries = entries.reverse();
    }
    if (cursor !== null) {
      const decoded = decodeCursor(cursor);
      if (!decoded.ok) {
        return decoded;
      }
      const position = readSeqCursor(decoded.value, direction);
      if (position === null) {
        return err(appError('validation_failed', 'cursor does not match this listing'));
      }
      entries = entries.filter((entry) =>
        direction === 'asc' ? entry.seq > position : entry.seq < position,
      );
    }
    const slice = entries.slice(0, limit);
    const last = slice.at(-1);
    const nextCursor =
      slice.length === limit && last !== undefined
        ? encodeCursor({ seq: last.seq, dir: direction })
        : null;
    return ok({ items: slice.map((entry) => entry.record), nextCursor });
  }
}

function matchesFilter(record: EventRecord, filter: EventLogFilter): boolean {
  if (filter.aggregate !== undefined && record.aggregate !== filter.aggregate) {
    return false;
  }
  if (filter.aggregateId !== undefined && record.aggregateId !== filter.aggregateId) {
    return false;
  }
  if (filter.types !== undefined && filter.types.length > 0) {
    if (!filter.types.some((type) => type === record.type)) {
      return false;
    }
  }
  return true;
}

function readSeqCursor(
  position: Record<string, string | number | boolean | null>,
  direction: SortDirection,
): number | null {
  const seq = position.seq;
  if (position.dir !== direction || typeof seq !== 'number' || !Number.isInteger(seq)) {
    return null;
  }
  return seq;
}
