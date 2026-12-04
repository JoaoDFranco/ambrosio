// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL knowledge transfer bundles on the review pool. A bundle ties a draft book to the two
 * mounted brains it moves knowledge between. The columns the schema holds (brains, mode, topic,
 * book, reviewed hash, status and timestamps) are stored as columns; everything else the transfer
 * keeps about its cited units, the owner's selections and the target revisions seen at review lives
 * in one JSON document in the `selections` column, so no later step re-reads the source brain.
 *
 * Updates are compare-and-set: a closed bundle never changes, and injection only succeeds while
 * the stored reviewed hash is the one the caller reviewed, so a book edited after review cannot be
 * injected under an older approval.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  TransferBundleRepository,
  TransferBundleRow,
  TransferBundleStatus,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { TransferMode } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, jsonbOf } from './repository-support.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

const EnvelopeSchema = Type.Object({
  draftBookAstSha256: Type.String(),
  chapters: Type.Array(Type.String()),
  citedUnitRevs: Type.Array(Type.String()),
  units: Type.Array(
    Type.Object({
      unitRef: Type.String(),
      originBrainId: Type.String(),
      unitKey: Type.String(),
      rev: Type.Number(),
      statement: Type.String(),
      statementHash: Type.String(),
      originKeys: Type.Array(Type.String()),
    }),
  ),
  selections: Type.Array(
    Type.Object({
      unitRef: Type.String(),
      decision: Type.Union([Type.Literal('inject'), Type.Literal('skip'), Type.Literal('adapt')]),
      adaptedStatement: Type.Optional(Type.String()),
    }),
  ),
  targetBaseRevisions: Type.Record(Type.String(), Type.Union([Type.Number(), Type.Null()])),
});

type BundleDbRow = {
  id: string;
  source_brain_id: string;
  target_brain_id: string;
  transfer_mode: TransferMode;
  topic_query: string;
  draft_book_id: string;
  book_slug: string;
  reviewed_book_ast_sha256: string | null;
  selections: unknown;
  generate_onboarding_cards: boolean;
  status: string;
};

function envelopeOf(row: TransferBundleRow): Result<ReturnType<typeof sql>> {
  return jsonbOf({
    draftBookAstSha256: row.draftBookAstSha256,
    chapters: [...row.chapters],
    citedUnitRevs: [...row.citedUnitRevs],
    units: row.units.map((unit) => ({ ...unit, originKeys: [...unit.originKeys] })),
    selections: row.selections.map((selection) => ({ ...selection })),
    targetBaseRevisions: { ...row.targetBaseRevisions },
  });
}

function checkRow(row: TransferBundleRow): Result<void> {
  if (!isUuid(row.transferId) || !isUuid(row.bookId)) {
    return err(appError('validation_failed', 'a bundle needs transfer and book UUIDs'));
  }
  if (row.reviewedBookAstSha256 !== null && !SHA256_HEX.test(row.reviewedBookAstSha256)) {
    return err(appError('validation_failed', 'the reviewed book hash must be a sha256 digest'));
  }
  if (row.status !== 'draft' && row.reviewedBookAstSha256 === null) {
    return err(
      appError('validation_failed', 'a reviewed or injected bundle needs its reviewed hash'),
    );
  }
  return ok(undefined);
}

export class PgTransferBundleRepository implements TransferBundleRepository {
  async insert(tx: Tx, row: TransferBundleRow): Promise<Result<void>> {
    const checked = checkRow(row);
    if (!checked.ok) {
      return checked;
    }
    if (row.status !== 'draft') {
      return err(appError('validation_failed', 'a bundle is created as a draft'));
    }
    const envelope = envelopeOf(row);
    if (!envelope.ok) {
      return envelope;
    }
    try {
      await sql`
        INSERT INTO brain.knowledge_transfer_bundle (
          id, source_brain_id, target_brain_id, transfer_mode, topic_query, draft_book_id,
          reviewed_book_ast_sha256, selections, generate_onboarding_cards, status
        ) VALUES (
          ${row.transferId}::uuid, ${row.sourceBrainId}, ${row.targetBrainId}, ${row.transferMode},
          ${row.topicQuery}, ${row.bookId}::uuid, ${row.reviewedBookAstSha256}, ${envelope.value},
          ${row.generateOnboardingFsrsCards}, 'draft'
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, transferId: string): Promise<Result<TransferBundleRow | null>> {
    if (!isUuid(transferId)) {
      return ok(null);
    }
    try {
      const result = await sql<BundleDbRow>`
        SELECT t.id, t.source_brain_id, t.target_brain_id, t.transfer_mode, t.topic_query,
               t.draft_book_id, b.slug AS book_slug, t.reviewed_book_ast_sha256, t.selections,
               t.generate_onboarding_cards, t.status
        FROM brain.knowledge_transfer_bundle t
        JOIN brain.library_book b ON b.id = t.draft_book_id
        WHERE t.id = ${transferId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const envelope = decodeStored(EnvelopeSchema, row.selections, 'transfer bundle');
      if (!envelope.ok) {
        return envelope;
      }
      if (row.status !== 'draft' && row.status !== 'reviewed' && row.status !== 'injected') {
        return err(appError('schema_mismatch', 'stored transfer bundle has an unknown status'));
      }
      const status: TransferBundleStatus = row.status;
      return ok({
        transferId: row.id,
        sourceBrainId: row.source_brain_id,
        targetBrainId: row.target_brain_id,
        transferMode: row.transfer_mode,
        topicQuery: row.topic_query,
        bookId: row.draft_book_id,
        bookSlug: row.book_slug,
        draftBookAstSha256: envelope.value.draftBookAstSha256,
        reviewedBookAstSha256: row.reviewed_book_ast_sha256,
        chapters: envelope.value.chapters,
        citedUnitRevs: envelope.value.citedUnitRevs,
        units: envelope.value.units,
        selections: envelope.value.selections,
        targetBaseRevisions: envelope.value.targetBaseRevisions,
        generateOnboardingFsrsCards: row.generate_onboarding_cards,
        status,
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: Tx, row: TransferBundleRow): Promise<Result<void>> {
    const checked = checkRow(row);
    if (!checked.ok) {
      return checked;
    }
    const envelope = envelopeOf(row);
    if (!envelope.ok) {
      return envelope;
    }
    try {
      const db = txOf(tx);
      const updated = await sql<{ id: string }>`
        UPDATE brain.knowledge_transfer_bundle
        SET reviewed_book_ast_sha256 = ${row.reviewedBookAstSha256},
            selections = ${envelope.value},
            status = ${row.status},
            reviewed_at = CASE
              WHEN ${row.status} IN ('reviewed', 'injected') THEN COALESCE(reviewed_at, now())
              ELSE reviewed_at
            END,
            injected_at = CASE WHEN ${row.status} = 'injected' THEN now() ELSE NULL END
        WHERE id = ${row.transferId}::uuid
          AND status IN ('draft', 'reviewed')
          AND (
            ${row.status} <> 'injected'
            OR (status = 'reviewed' AND reviewed_book_ast_sha256 = ${row.reviewedBookAstSha256})
          )
        RETURNING id
      `.execute(db);
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      const stored = await sql<{ status: string }>`
        SELECT status FROM brain.knowledge_transfer_bundle WHERE id = ${row.transferId}::uuid
      `.execute(db);
      const current = stored.rows[0];
      if (current === undefined) {
        return err(appError('not_found', 'transfer bundle not found'));
      }
      const closed = current.status !== 'draft' && current.status !== 'reviewed';
      return err(
        appError(
          'conflict',
          closed ? 'the transfer bundle is closed' : 'the book changed since it was reviewed',
          { reason: closed ? 'bundle_closed' : 'payload_hash_mismatch' },
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}
