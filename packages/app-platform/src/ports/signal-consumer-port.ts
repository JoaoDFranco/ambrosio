// SPDX-License-Identifier: Apache-2.0
// Signal intake ports: outbound-only consumers, the signal event store and the triage handler.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ErrorCode, Iso8601, Result } from '@ambrosio/kernel';
import type { PendingSignal } from '@ambrosio/domain-platform';
import type {
  SignalConnectorKind,
  SignalConsumerOffset,
  SignalDlqRecord,
  SignalEnvelope,
} from '@ambrosio/schemas';

export interface ConsumedItem {
  /** Raw envelope; the bus validates it before anything is stored. */
  readonly envelope: unknown;
  readonly offset: bigint;
  /** Source partition the offset belongs to. */
  readonly partition: string;
}

export interface ConsumedBatch {
  readonly connectorId: string;
  readonly items: readonly ConsumedItem[];
}

/**
 * Pulls signals from one external source. Implementations dial out only: this port has no method
 * that listens, serves or accepts inbound connections.
 */
export interface SignalConsumerPort {
  readonly connectorId: string;
  readonly kind: SignalConnectorKind;
  poll(input: { maxItems: number; signal?: AbortSignal }): Promise<Result<ConsumedBatch>>;
  commit(input: { partition: string; offset: bigint }): Promise<Result<void>>;
  close(): Promise<Result<void>>;
}

export type SignalDisposition = 'ignored' | 'ingested' | 'notified' | 'prestaged' | 'dead_lettered';

export interface StoredPendingSignal extends PendingSignal {
  readonly id: string;
  readonly firstFailedAt?: Iso8601;
}

export interface SignalEventRow {
  readonly id: string;
  readonly envelope: SignalEnvelope;
  readonly partitionKey: string;
  /** Source partition the offset belongs to. */
  readonly sourcePartition: string;
  readonly offset: bigint;
  readonly lane: 'live' | 'backfill';
  readonly receivedAt: Iso8601;
}

export interface SignalConnectorStatus {
  readonly committed: string | null;
  readonly pending: number;
  readonly deadLettered: number;
}

export interface SignalEventStore {
  insertIfNew(tx: Tx, row: SignalEventRow): Promise<Result<'inserted' | 'duplicate'>>;
  pending(tx: Tx, input: { limit: number }): Promise<Result<readonly StoredPendingSignal[]>>;
  markProcessed(tx: Tx, eventId: string, disposition: SignalDisposition): Promise<Result<void>>;
  recordAttempt(
    tx: Tx,
    input: {
      eventId: string;
      attempts: number;
      notBefore: Iso8601;
      lastError: ErrorCode;
      firstFailedAt: Iso8601;
    },
  ): Promise<Result<void>>;
  /**
   * Writes a dead-letter row. When `origin` is given the source offset counts as persisted, so a
   * rejected envelope never blocks the offset commit behind it.
   */
  deadLetter(
    tx: Tx,
    row: SignalDlqRecord,
    origin?: { connectorId: string; partition: string; offset: bigint },
  ): Promise<Result<void>>;
  replay(tx: Tx, input: { ids: readonly string[] | 'all'; at: Iso8601 }): Promise<Result<number>>;
  offsets(
    tx: Tx,
    connectorId: string,
    partition: string,
  ): Promise<Result<readonly { offset: bigint; persisted: boolean }[]>>;
  saveCommittedOffset(tx: Tx, row: SignalConsumerOffset): Promise<Result<void>>;
  status(tx: Tx, connectorId: string): Promise<Result<SignalConnectorStatus>>;
}

export interface SignalTriageHandler {
  handle(
    ctx: UseCaseContext,
    event: { id: string; envelope: SignalEnvelope; offset: bigint },
  ): Promise<Result<SignalDisposition>>;
}
