// SPDX-License-Identifier: Apache-2.0
// Append-only event log read port.

import type { Tx } from '@ambrosio/app-kit';
import type { DomainEvent, Page, Result } from '@ambrosio/kernel';
import type { EventType } from '@ambrosio/schemas';

/** A persisted domain event; log order lives in the repository and its opaque cursors. */
export type EventRecord = {
  readonly id: string;
} & DomainEvent;

export interface EventLogFilter {
  readonly aggregate?: string;
  readonly aggregateId?: string;
  readonly types?: readonly EventType[];
}

export interface EventLogRepository {
  /** Pages matching events oldest first. */
  list(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>>;
  /** Pages matching events newest first; cursors are not interchangeable with {@link list}. */
  listNewestFirst(
    tx: Tx,
    filter: EventLogFilter,
    cursor: string | null,
    limit: number,
  ): Promise<Result<Page<EventRecord>>>;
  after(tx: Tx, afterId: string, limit: number): Promise<Result<readonly EventRecord[]>>;
  headId(tx: Tx): Promise<string | null>;
  exists(tx: Tx, id: string): Promise<boolean>;
}
