// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL export record repository. Runs on the app pool inside the caller's transaction.
 * Rows hold paths and hashes only. A confidential export needs its approval id, and a restricted
 * classification is refused before any SQL runs.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { ExportRecordRow, ExportRepository } from '@ambrosio/app-platform';
import {
  appError,
  clampLimit,
  decodeCursor,
  encodeCursor,
  err,
  ok,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { sql, type Selectable } from 'kysely';

import type { ExportRecordTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  type ConstraintRule,
  errOf,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
} from './repository-support.js';

export const CONFIDENTIAL_CHECK: readonly ConstraintRule[] = [
  {
    constraint: 'export_record_check',
    code: 'approval_required',
    message: 'a confidential export needs an approval',
  },
];

type ExportRecordInput = Omit<ExportRecordRow, 'createdAt'> & { readonly createdAt?: string };

type ExportRecordWithStamp = Selectable<ExportRecordTable> & { created_at_text: string };

function recordOf(row: Selectable<ExportRecordTable>): ExportRecordRow {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    format: row.format,
    path: row.path,
    contentHash: row.content_hash,
    maxClassification: row.max_classification,
    redactionReport: row.redaction_report,
    approvalId: row.approval_id,
    createdAt: isoOf(row.created_at),
  };
}

/** Kysely implementation of {@link ExportRepository}; wire it with the app pool. */
export class PgExportRecordRepository implements ExportRepository {
  async insert(tx: Tx, row: ExportRecordInput): Promise<void> {
    const classification: string = row.maxClassification;
    if (classification === 'restricted') {
      throwFailure('validation_failed', 'restricted content is never exported');
    }
    if (classification === 'confidential' && row.approvalId === null) {
      throwFailure('approval_required', 'a confidential export needs an approval');
    }
    const report = jsonbOf<ExportRecordTable['redaction_report']>(row.redactionReport);
    if (!report.ok) {
      throwFailure('validation_failed', 'redaction report is not canonical JSON');
    }
    try {
      await txOf(tx)
        .insertInto('public.export_record')
        .values({
          id: row.id,
          workspace_id: row.workspaceId,
          kind: row.kind as ExportRecordTable['kind'],
          format: row.format,
          path: row.path,
          content_hash: row.contentHash,
          max_classification: row.maxClassification,
          redaction_report: report.value,
          approval_id: row.approvalId,
          ...(row.createdAt === undefined ? {} : { created_at: row.createdAt }),
        })
        .execute();
    } catch (error) {
      throwMapped(error, CONFIDENTIAL_CHECK);
    }
  }

  async list(
    tx: Tx,
    workspaceId: string,
    limit: number,
    afterCursor: string | null,
  ): Promise<Result<Page<ExportRecordRow>>> {
    let position: { readonly at: string; readonly id: string } | null = null;
    if (afterCursor !== null) {
      const decoded = decodeCursor(afterCursor);
      if (!decoded.ok) {
        return decoded;
      }
      const at = decoded.value['at'];
      const id = decoded.value['id'];
      if (typeof at !== 'string' || typeof id !== 'string') {
        return err(appError('validation_failed', 'cursor does not belong to the export listing'));
      }
      position = { at, id };
    }
    const size = clampLimit(limit);
    try {
      let query = txOf(tx)
        .selectFrom('public.export_record')
        .selectAll()
        .select(sql<string>`created_at::text`.as('created_at_text'))
        .where('workspace_id', '=', workspaceId);
      if (position !== null) {
        query = query.where(
          sql<boolean>`(created_at, id) < (${position.at}::timestamptz, ${position.id}::uuid)`,
        );
      }
      const rows: ExportRecordWithStamp[] = await query
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(size + 1)
        .execute();
      const visible = rows.slice(0, size);
      const last = visible.at(-1);
      const nextCursor =
        rows.length > size && last !== undefined
          ? encodeCursor({ at: last.created_at_text, id: last.id })
          : null;
      return ok({ items: visible.map(recordOf), nextCursor });
    } catch (error) {
      return errOf(error);
    }
  }
}
