// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL Slack outbox repository. Runs on the app pool inside the caller's transaction. Rows
 * are idempotent on the idempotency key, status changes are compare-and-set, and the table CHECKs
 * back the approval requirement for every state that implies a send.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  OutboxListFilter,
  OutboxRepository,
  StoredOutboxMessage,
} from '@ambrosio/app-platform';
import { clampLimit, type AppError, type Result, err, ok, appError } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import type { Insertable, Selectable } from 'kysely';

import type { SlackOutboxTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  RepositoryFailure,
  type ConstraintRule,
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

const DestinationSchema = Type.Object({
  type: Type.Union([Type.Literal('channel'), Type.Literal('thread'), Type.Literal('dm')]),
  to: Type.String(),
  threadTs: Type.Optional(Type.String()),
});

const SourceSchema = Type.Object({ kind: Type.String(), id: Type.String() });

const ScanSchema = Type.Union([
  Type.Object({}, { additionalProperties: false }),
  Type.Object({ secrets: Type.Number(), pii: Type.Number(), customerIds: Type.Number() }),
]);

const PayloadSchema = Type.Object({
  text: Type.String(),
  blocks: Type.Union([Type.Array(Type.Unknown()), Type.Null()]),
  ts: Type.Union([Type.String(), Type.Null()]),
  auditReason: Type.Union([Type.String(), Type.Null()]),
  sendStartedAt: Type.Union([Type.String(), Type.Null()]),
  approvalReceipt: Type.Union([
    Type.Object({
      approvalId: Type.String(),
      payloadHash: Type.String(),
      consumedAt: Type.String(),
    }),
    Type.Null(),
  ]),
});

export const OUTBOX_CHECKS: readonly ConstraintRule[] = [
  {
    constraint: 'slack_outbox_check',
    code: 'approval_required',
    message: 'this outbox status requires an approval token',
  },
  {
    constraint: 'slack_outbox_check1',
    code: 'validation_failed',
    message: 'a sent outbox message needs a post time',
  },
];

const APPROVAL_BACKED: ReadonlySet<StoredOutboxMessage['status']> = new Set([
  'approved',
  'sending',
  'sent',
  'unknown',
]);

function messageOf(row: Selectable<SlackOutboxTable>): StoredOutboxMessage {
  const destination = unwrapStored(decodeStored(DestinationSchema, row.destination, 'destination'));
  const payload = unwrapStored(decodeStored(PayloadSchema, row.payload, 'outbox payload'));
  const source = unwrapStored(decodeStored(SourceSchema, row.source, 'outbox source'));
  const scan = unwrapStored(decodeStored(ScanSchema, row.scan, 'outbox scan'));
  return {
    id: row.id,
    destination: {
      type: destination.type,
      to: destination.to,
      ...(destination.threadTs === undefined ? {} : { threadTs: destination.threadTs }),
    },
    text: payload.text,
    blocks: payload.blocks,
    source,
    scan: 'secrets' in scan ? scan : null,
    payloadHash: row.payload_hash,
    status: row.status,
    ...(row.delivery_path === 'slack_app' || row.delivery_path === 'copy_and_deep_link'
      ? { deliveryPath: row.delivery_path }
      : {}),
    permalink: row.permalink,
    ...(row.posted_at === null ? {} : { postedAt: isoOf(row.posted_at) }),
    ...(payload.sendStartedAt === null ? {} : { sendStartedAt: payload.sendStartedAt }),
    idempotencyKey: row.idempotency_key,
    ...(row.approval_token === null ? {} : { approvalId: row.approval_token }),
    approvalReceipt: payload.approvalReceipt,
    auditReason: payload.auditReason,
    ts: payload.ts,
  };
}

function columnsOf(
  message: StoredOutboxMessage,
): Result<Omit<Insertable<SlackOutboxTable>, 'id' | 'idempotency_key'>> {
  const approvalToken = message.approvalId ?? message.approvalReceipt?.approvalId ?? null;
  if (APPROVAL_BACKED.has(message.status) && approvalToken === null) {
    return err(appError('approval_required', 'this outbox status requires an approval token'));
  }
  if (message.status === 'sent' && message.postedAt === undefined) {
    return err(appError('validation_failed', 'a sent outbox message needs a post time'));
  }
  const destination = jsonbOf<SlackOutboxTable['destination']>(message.destination);
  const payload = jsonbOf<SlackOutboxTable['payload']>({
    text: message.text,
    blocks: message.blocks,
    ts: message.ts,
    auditReason: message.auditReason,
    sendStartedAt: message.sendStartedAt ?? null,
    approvalReceipt: message.approvalReceipt,
  });
  const source = jsonbOf<NonNullable<SlackOutboxTable['source']>>(message.source);
  const scan = jsonbOf<NonNullable<SlackOutboxTable['scan']>>(message.scan ?? {});
  if (!destination.ok) {
    return destination;
  }
  if (!payload.ok) {
    return payload;
  }
  if (!source.ok) {
    return source;
  }
  if (!scan.ok) {
    return scan;
  }
  return ok({
    destination: destination.value,
    payload: payload.value,
    payload_hash: message.payloadHash,
    status: message.status,
    approval_token: approvalToken,
    source: source.value,
    scan: scan.value,
    delivery_path: message.deliveryPath ?? null,
    permalink: message.permalink ?? null,
    posted_at: message.postedAt ?? null,
  });
}

/** Kysely implementation of {@link OutboxRepository}; wire it with the app pool. */
export class PgOutboxRepository implements OutboxRepository {
  /** Inserts once per idempotency key; a repeat leaves the first row in place. */
  async insert(tx: Tx, message: StoredOutboxMessage): Promise<void> {
    const columns = columnsOf(message);
    if (!columns.ok) {
      throw new RepositoryFailure(columns.error);
    }
    try {
      await txOf(tx)
        .insertInto('public.slack_outbox')
        .values({
          id: message.id,
          idempotency_key: message.idempotencyKey ?? `outbox:${message.id}`,
          ...columns.value,
        })
        .onConflict((conflict) => conflict.column('idempotency_key').doNothing())
        .execute();
    } catch (error) {
      throwMapped(error, OUTBOX_CHECKS);
    }
  }

  /** Changes a row from the status it holds now; a missing row is `not_found`. */
  async update(tx: Tx, message: StoredOutboxMessage): Promise<void> {
    try {
      const current = await txOf(tx)
        .selectFrom('public.slack_outbox')
        .select('status')
        .where('id', '=', message.id)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        throwFailure('not_found', 'outbox message not found');
      }
      const result = await this.updateIfStatus(tx, message, current.status);
      if (!result.ok) {
        throw new RepositoryFailure(result.error);
      }
    } catch (error) {
      throwMapped(error, OUTBOX_CHECKS);
    }
  }

  /** Compare-and-set update: zero matching rows is `conflict`. */
  async updateIfStatus(
    tx: Tx,
    message: StoredOutboxMessage,
    expectedStatus: StoredOutboxMessage['status'],
  ): Promise<Result<void, AppError>> {
    const columns = columnsOf(message);
    if (!columns.ok) {
      return columns;
    }
    try {
      const updated = await txOf(tx)
        .updateTable('public.slack_outbox')
        .set({ ...columns.value, updated_at: new Date() })
        .where('id', '=', message.id)
        .where('status', '=', expectedStatus)
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        return err(appError('conflict', 'outbox message status changed concurrently'));
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error, OUTBOX_CHECKS);
    }
  }

  async findById(tx: Tx, id: string): Promise<StoredOutboxMessage | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.slack_outbox')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : messageOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async findByIdempotencyKey(tx: Tx, key: string): Promise<StoredOutboxMessage | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.slack_outbox')
        .selectAll()
        .where('idempotency_key', '=', key)
        .executeTakeFirst();
      return row === undefined ? null : messageOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async list(tx: Tx, filter: OutboxListFilter): Promise<readonly StoredOutboxMessage[]> {
    try {
      let query = txOf(tx).selectFrom('public.slack_outbox').selectAll();
      if (filter.status !== undefined) {
        query = query.where('status', '=', filter.status);
      }
      const rows = await query
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(clampLimit(filter.limit))
        .execute();
      return rows.map(messageOf);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async countPostedSince(tx: Tx, since: Date): Promise<number> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.slack_outbox')
        .select((builder) => builder.fn.countAll<string>().as('total'))
        .where('status', '=', 'sent')
        .where('posted_at', '>=', since)
        .executeTakeFirstOrThrow();
      return Number(row.total);
    } catch (error) {
      return throwMapped(error);
    }
  }
}
