// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL approval repository. Runs on the app pool (the Kysely handle behind the unit of
 * work); it never opens its own connection. A token is consumed by one conditional UPDATE inside
 * the caller's transaction, so a second consumer can never win.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ApprovalPreview,
  ApprovalRecord,
  ApprovalRepository,
  PersistedApprovalToken,
} from '@ambrosio/app-platform';
import type { Iso8601 } from '@ambrosio/kernel';
import { ApprovalActionSchema, type ApprovalBinding } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import type { Insertable, Selectable } from 'kysely';

import type { ApprovalTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  decodeStored,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

const PreviewSchema = Type.Object({
  payload: Type.Unknown(),
  rendered: Type.Optional(Type.Unknown()),
});

function recordOf(row: Selectable<ApprovalTable>): ApprovalRecord {
  const action = unwrapStored(decodeStored(ApprovalActionSchema, row.action, 'approval action'));
  const preview = unwrapStored(decodeStored(PreviewSchema, row.preview, 'approval preview'));
  const binding: ApprovalBinding = {
    ...(row.destination === null ? {} : { destination: row.destination }),
    ...(row.head_sha === null ? {} : { headSha: row.head_sha }),
  };
  return {
    token: {
      id: row.id,
      action,
      payloadHash: row.payload_hash,
      binding,
      status: row.status,
      issuedAt: isoOf(row.issued_at),
      expiresAt: isoOf(row.expires_at),
      consumedAt: row.used_at === null ? null : isoOf(row.used_at),
    },
    preview: {
      payload: preview.payload,
      ...(preview.rendered === undefined ? {} : { rendered: preview.rendered }),
    },
  };
}

/** Kysely implementation of {@link ApprovalRepository}; wire it with the app pool. */
export class PgApprovalRepository implements ApprovalRepository {
  async insert(tx: Tx, token: PersistedApprovalToken, preview: ApprovalPreview): Promise<void> {
    const action = decodeStored(ApprovalActionSchema, token.action, 'approval action');
    if (!action.ok) {
      throwFailure('validation_failed', 'approval action is not a current action');
    }
    const previewColumn = jsonbOf<ApprovalTable['preview']>({
      payload: preview.payload,
      ...(preview.rendered === undefined ? {} : { rendered: preview.rendered }),
    });
    if (!previewColumn.ok) {
      throwFailure('validation_failed', 'approval preview is not canonical JSON');
    }
    const row: Insertable<ApprovalTable> = {
      id: token.id,
      action: token.action,
      payload_hash: token.payloadHash,
      destination: token.binding.destination ?? null,
      head_sha: token.binding.headSha ?? null,
      preview: previewColumn.value,
      status: 'issued',
      issued_at: token.issuedAt,
      expires_at: token.expiresAt,
    };
    try {
      await txOf(tx).insertInto('public.approval').values(row).execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async findById(tx: Tx, id: string): Promise<ApprovalRecord | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.approval')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : recordOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async findForUpdate(tx: Tx, id: string): Promise<ApprovalRecord | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.approval')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      return row === undefined ? null : recordOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  /** Returns false when the token is no longer issued or has expired at `consumedAt`. */
  async markConsumed(tx: Tx, id: string, consumedAt: Iso8601): Promise<boolean> {
    try {
      const consumed = await txOf(tx)
        .updateTable('public.approval')
        .set({ status: 'consumed', used_at: consumedAt, updated_at: consumedAt })
        .where('id', '=', id)
        .where('status', '=', 'issued')
        .where('expires_at', '>', new Date(consumedAt))
        .returning('id')
        .executeTakeFirst();
      return consumed !== undefined;
    } catch (error) {
      return throwMapped(error);
    }
  }

  /** Moves only an issued token to expired; consumed and revoked rows are never touched. */
  async markExpired(tx: Tx, id: string): Promise<void> {
    try {
      await txOf(tx)
        .updateTable('public.approval')
        .set({ status: 'expired', updated_at: new Date() })
        .where('id', '=', id)
        .where('status', '=', 'issued')
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }
}
