// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories of hardened ingestion: the source snapshot store, the ingestion
 * checkpoint, the proposal reader and the Dream consolidation cursor. Snapshots and checkpoints are
 * written on the ingest pool, which holds no `UPDATE` or `DELETE` on `work.source`; the only column
 * writes a source ever sees are the consolidation columns, set on the Dream pool.
 *
 * The snapshot bytes live with the snapshot file store, not in the database: the source row keeps
 * the hash, the classification and the provenance, and records the byte length in its metadata.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  IngestCheckpoint,
  IngestKind,
  IngestProposalReader,
  IngestProposalRow,
  IngestSourceRepository,
  SourceSnapshotV2,
  SourceStore,
} from '@ambrosio/app-knowledge';
import { SOURCE_KINDS, type SourceKind } from '@ambrosio/domain-knowledge';
import {
  appError,
  clampLimit,
  err,
  ok,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { AuthorityClassSchema } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { CLASSIFICATION_ORDER, isUuid, requireWorkspace } from './knowledge-rows.js';
import {
  cursorText,
  decodePageCursor,
  errOf,
  isoOf,
  jsonbOf,
  pageOf,
} from './repository-support.js';

const INGEST_KINDS: readonly IngestKind[] = [
  'document',
  'meeting_note',
  'transcript',
  'note',
  'form',
];

function ingestKindOf(value: string): IngestKind | null {
  return INGEST_KINDS.find((candidate) => candidate === value) ?? null;
}

function sourceKindOf(value: unknown): SourceKind {
  return SOURCE_KINDS.find((candidate) => candidate === value) ?? 'note';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type SourceRow = {
  id: string;
  workspace_id: string;
  kind: string;
  uri: string | null;
  title: string | null;
  content_hash: string;
  origin: string;
  classification: string;
  captured_at: Date | string;
  captured_by: string;
  metadata: unknown;
  origin_key: string;
  authority_class: string;
};

function snapshotFromRow(row: SourceRow): Result<SourceSnapshotV2> {
  const ingestKind = ingestKindOf(row.kind);
  if (ingestKind === null) {
    return err(appError('schema_mismatch', 'stored source kind is not an ingest kind'));
  }
  if (row.origin !== 'human' && row.origin !== 'machine') {
    return err(appError('schema_mismatch', 'stored source origin is unknown'));
  }
  const classification = CLASSIFICATION_ORDER.find((candidate) => candidate === row.classification);
  if (classification === undefined) {
    return err(appError('schema_mismatch', 'stored source classification is unknown'));
  }
  if (!Value.Check(AuthorityClassSchema, row.authority_class)) {
    return err(appError('schema_mismatch', 'stored source authority class is unknown'));
  }
  const metadata = isRecord(row.metadata) ? row.metadata : {};
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    kind: sourceKindOf(metadata['snapshotKind']),
    uri: row.uri,
    title: row.title,
    contentHash: row.content_hash,
    origin: row.origin,
    classification,
    capturedAt: isoOf(row.captured_at),
    capturedBy: row.captured_by,
    originKey: row.origin_key,
    authorityClass: row.authority_class,
    ingestKind,
  });
}

/**
 * Source snapshots on the ingest pool. A put is idempotent on the workspace and content hash, and
 * writes one capture row on every call, so a repeated capture is still visible to origin lookups.
 */
export class PgSourceRepository implements SourceStore {
  async put(
    tx: Tx,
    snapshot: SourceSnapshotV2,
    bytes: Uint8Array,
  ): Promise<Result<{ sourceId: string; existing: boolean }>> {
    if (snapshot.classification === 'restricted') {
      return err(appError('validation_failed', 'restricted source content is never stored'));
    }
    if (!isUuid(snapshot.id) || !isUuid(snapshot.workspaceId)) {
      return err(appError('validation_failed', 'the snapshot ids must be UUIDs'));
    }
    const metadata = jsonbOf<unknown>({
      snapshotKind: snapshot.kind,
      byteLength: bytes.byteLength,
    });
    if (!metadata.ok) {
      return metadata;
    }
    try {
      const db = txOf(tx);
      const inserted = await sql<{ id: string }>`
        INSERT INTO work.source (
          id, workspace_id, kind, uri, title, content_hash, content_path, origin, classification,
          captured_at, captured_by, metadata, origin_key, authority_class
        ) VALUES (
          ${snapshot.id}::uuid, ${snapshot.workspaceId}::uuid, ${snapshot.ingestKind},
          ${snapshot.uri}, ${snapshot.title}, ${snapshot.contentHash}, NULL, ${snapshot.origin},
          ${snapshot.classification}, ${snapshot.capturedAt}::timestamptz, ${snapshot.capturedBy},
          ${metadata.value}, ${snapshot.originKey}, ${snapshot.authorityClass}
        )
        ON CONFLICT (workspace_id, content_hash) DO NOTHING
        RETURNING id
      `.execute(db);
      let sourceId = inserted.rows[0]?.id;
      const existing = sourceId === undefined;
      if (sourceId === undefined) {
        const found = await sql<{ id: string }>`
          SELECT s.id
          FROM work.source s
          WHERE s.workspace_id = ${snapshot.workspaceId}::uuid
            AND s.content_hash = ${snapshot.contentHash}
        `.execute(db);
        sourceId = found.rows[0]?.id;
      }
      if (sourceId === undefined) {
        return err(appError('unavailable', 'the source row could not be read back'));
      }
      await sql`
        INSERT INTO work.source_capture (workspace_id, source_id, kind, origin_key, captured_at)
        VALUES (
          ${snapshot.workspaceId}::uuid, ${sourceId}::uuid, ${snapshot.ingestKind},
          ${snapshot.originKey}, ${snapshot.capturedAt}::timestamptz
        )
      `.execute(db);
      return ok({ sourceId, existing });
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, sourceId: string): Promise<Result<SourceSnapshotV2 | null>> {
    if (!isUuid(sourceId)) {
      return ok(null);
    }
    try {
      const result = await sql<SourceRow>`
        SELECT s.id, s.workspace_id, s.kind, s.uri, s.title, s.content_hash, s.origin,
               s.classification, s.captured_at, s.captured_by, s.metadata, s.origin_key,
               s.authority_class
        FROM work.source s
        WHERE s.id = ${sourceId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : snapshotFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }
}

const STRICTER: readonly string[] = CLASSIFICATION_ORDER;

type CheckpointRow = {
  id: string;
  classification: string;
  converted_md_hash: string | null;
  extraction_done_at: Date | string | null;
};

function checkpointFromRow(row: CheckpointRow): IngestCheckpoint {
  return {
    id: row.id,
    convertedMdHash: row.converted_md_hash,
    extractionDoneAt: row.extraction_done_at === null ? null : isoOf(row.extraction_done_at),
  };
}

/**
 * Ingestion checkpoints on the ingest pool: one row per workspace and blob hash. The converted
 * markdown hash, once stored, is never cleared or replaced, and the classification only tightens.
 */
export class PgIngestSourceRepository implements IngestSourceRepository {
  async upsertCheckpoint(
    tx: Tx,
    row: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly blobHash: string;
      readonly classification: string;
      readonly convertedMdHash: string | null;
    },
  ): Promise<Result<IngestCheckpoint>> {
    const checked = requireWorkspace(row.workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (row.classification === 'restricted' || !STRICTER.includes(row.classification)) {
      return err(appError('validation_failed', 'a checkpoint stores a servable classification'));
    }
    try {
      const db = txOf(tx);
      await sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${`ingest_source:${row.workspaceId}:${row.blobHash}`}, 0)
        )
      `.execute(db);
      const existing = await sql<CheckpointRow>`
        SELECT c.id, c.classification, c.converted_md_hash, c.extraction_done_at
        FROM public.ingest_source c
        WHERE c.workspace_id = ${row.workspaceId}::uuid AND c.blob_hash = ${row.blobHash}
        ORDER BY c.id
        LIMIT 1
      `.execute(db);
      const current = existing.rows[0];
      if (current === undefined) {
        const created = await sql<CheckpointRow>`
          INSERT INTO public.ingest_source (
            workspace_id, kind, blob_hash, classification, converted_md_hash
          ) VALUES (
            ${row.workspaceId}::uuid, ${row.kind}, ${row.blobHash}, ${row.classification},
            ${row.convertedMdHash}
          )
          RETURNING id, classification, converted_md_hash, extraction_done_at
        `.execute(db);
        const inserted = created.rows[0];
        return inserted === undefined
          ? err(appError('unavailable', 'the checkpoint insert returned no row'))
          : ok(checkpointFromRow(inserted));
      }
      const tightened =
        STRICTER.indexOf(row.classification) > STRICTER.indexOf(current.classification)
          ? row.classification
          : current.classification;
      const updated = await sql<CheckpointRow>`
        UPDATE public.ingest_source
        SET converted_md_hash = coalesce(converted_md_hash, ${row.convertedMdHash}),
            classification = ${tightened}
        WHERE id = ${current.id}::uuid
        RETURNING id, classification, converted_md_hash, extraction_done_at
      `.execute(db);
      const stored = updated.rows[0];
      return stored === undefined
        ? err(appError('unavailable', 'the checkpoint update returned no row'))
        : ok(checkpointFromRow(stored));
    } catch (error) {
      return errOf(error);
    }
  }

  async markExtractionDone(tx: Tx, id: string, at: Iso8601): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the checkpoint does not exist'));
    }
    try {
      const result = await sql<{ id: string }>`
        UPDATE public.ingest_source
        SET extraction_done_at = coalesce(extraction_done_at, ${at}::timestamptz)
        WHERE id = ${id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return result.rows.length === 0
        ? err(appError('not_found', 'the checkpoint does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listUnfinished(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly ingestId: string }[]>> {
    try {
      const result = await sql<{ source_id: string; ingest_id: string }>`
        SELECT s.id AS source_id, c.id AS ingest_id
        FROM public.ingest_source c
        JOIN work.source s ON s.workspace_id = c.workspace_id AND s.content_hash = c.blob_hash
        WHERE c.extraction_done_at IS NULL AND c.converted_md_hash IS NOT NULL
        ORDER BY s.captured_at, s.id
        LIMIT ${clampLimit(limit)}
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => ({ sourceId: row.source_id, ingestId: row.ingest_id })));
    } catch (error) {
      return errOf(error);
    }
  }

  async priorSnapshotFor(
    tx: Tx,
    key: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly originKey: string;
      readonly excludeSourceId: string;
    },
  ): Promise<Result<{ readonly sourceId: string; readonly convertedMdHash: string } | null>> {
    const checked = requireWorkspace(key.workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(key.excludeSourceId)) {
      return err(appError('validation_failed', 'the excluded source id must be a UUID'));
    }
    try {
      const result = await sql<{ id: string; converted_md_hash: string }>`
        SELECT s.id, c.converted_md_hash
        FROM work.source s
        JOIN public.ingest_source c
          ON c.workspace_id = s.workspace_id AND c.blob_hash = s.content_hash
        WHERE s.workspace_id = ${key.workspaceId}::uuid
          AND s.kind = ${key.kind}
          AND s.origin_key = ${key.originKey}
          AND s.id <> ${key.excludeSourceId}::uuid
          AND c.converted_md_hash IS NOT NULL
        ORDER BY s.captured_at DESC, s.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(
        row === undefined ? null : { sourceId: row.id, convertedMdHash: row.converted_md_hash },
      );
    } catch (error) {
      return errOf(error);
    }
  }
}

type ProposalListRow = {
  id: string;
  kind: IngestProposalRow['kind'];
  status: IngestProposalRow['status'];
  target_ref: string | null;
  payload: unknown;
  position: string;
};

function proposalRowOf(sourceId: string, row: ProposalListRow): IngestProposalRow {
  const payload = isRecord(row.payload) ? row.payload : {};
  const refs = payload['expectedUnitRefs'];
  const segment = payload['segmentSeq'];
  return {
    proposalId: row.id,
    kind: row.kind,
    status: row.status,
    statement: typeof payload['statement'] === 'string' ? payload['statement'] : '',
    unitKey: row.target_ref,
    segmentSeq: typeof segment === 'number' && Number.isInteger(segment) ? segment : 0,
    probeOfSource: payload['probeOfSource'] === sourceId,
    expectedUnitRefs: Array.isArray(refs)
      ? refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
  };
}

/** Reads the proposals whose evidence cites a source, oldest first, on the ingest pool. */
export class PgIngestProposalReader implements IngestProposalReader {
  async listBySource(
    tx: Tx,
    sourceId: string,
    page: { readonly cursor?: string; readonly limit: number },
  ): Promise<Result<Page<IngestProposalRow>>> {
    if (!isUuid(sourceId)) {
      return ok({ items: [], nextCursor: null });
    }
    const position = decodePageCursor(page.cursor);
    if (!position.ok) {
      return position;
    }
    let afterAt: string | null = null;
    let afterId: string | null = null;
    if (position.value !== null) {
      const at = cursorText(position.value, 'at');
      const id = cursorText(position.value, 'id');
      if (!at.ok) {
        return at;
      }
      if (!id.ok) {
        return id;
      }
      if (!isUuid(id.value)) {
        return err(appError('validation_failed', 'cursor does not belong to this list'));
      }
      afterAt = at.value;
      afterId = id.value;
    }
    const limit = clampLimit(page.limit);
    try {
      const result = await sql<ProposalListRow>`
        SELECT p.id, p.kind, p.status, p.target_ref, p.payload,
               to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
        FROM work.proposal p
        JOIN work.source s ON s.id = ${sourceId}::uuid AND s.workspace_id = p.workspace_id
        WHERE (
            p.evidence @> jsonb_build_array(jsonb_build_object('sourceId', ${sourceId}::text))
            OR p.payload -> 'evidence'
               @> jsonb_build_array(jsonb_build_object('sourceId', ${sourceId}::text))
          )
          AND (
            ${afterAt}::text IS NULL
            OR (p.created_at, p.id) > (${afterAt}::timestamptz, ${afterId}::uuid)
          )
        ORDER BY p.created_at, p.id
        LIMIT ${limit + 1}
      `.execute(txOf(tx));
      return ok(
        pageOf(
          result.rows,
          limit,
          (row) => proposalRowOf(sourceId, row),
          (row) => ({ at: row.position, id: row.id }),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}

/**
 * Marks sources as consolidated on the Dream pool. That pool may write the two consolidation
 * columns of a source and nothing else; ids named in `heldOut` are skipped.
 */
export class PgSourceConsolidation {
  async markConsolidated(
    tx: Tx,
    input: {
      readonly sourceIds: readonly string[];
      readonly runId: string;
      readonly at: Iso8601;
      readonly heldOut?: readonly string[];
    },
  ): Promise<Result<void>> {
    const skipped = new Set(input.heldOut ?? []);
    const ids = [...new Set(input.sourceIds)].filter((id) => isUuid(id) && !skipped.has(id));
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE work.source
        SET consolidated_at = ${input.at}::timestamptz, consolidation_run = ${input.runId}
        WHERE id = ANY (${ids}::uuid[]) AND consolidated_at IS NULL
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
