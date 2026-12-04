// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository for spec-first session state in `work.egm_session`. It runs on the app
 * pool inside the caller's transaction.
 *
 * The columns hold what the table constrains: workspace, phase, spec path and hash, lock holder,
 * banners, stage receipts, the drift report and the version. The rest of a session (work item,
 * repository, shadow path, workflow state, engine state, spec text, notes, turn runs and spec
 * clauses) lives in one document in the `decisions` column. Updates compare the version column,
 * so a stale writer changes nothing and receives `conflict`. Reads that name a workspace never
 * return another workspace's session.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { EgmSessionRepository, EgmSessionRow } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

type JsonFragment = ReturnType<typeof sql>;

/** Location of the working spec inside the session shadow; it is the same for every session. */
const SPEC_PATH = 'egm/spec.md';

const DriftReportSchema = Type.Object({ entries: Type.Array(Type.Unknown()) });

const SessionDocumentSchema = Type.Object({
  workItemId: Type.String(),
  repoSlug: Type.String(),
  shadowPath: Type.String(),
  state: Type.Object(
    { workflowId: Type.String(), phase: Type.String() },
    { additionalProperties: true },
  ),
  engine: Type.Union([Type.Null(), Type.Object({}, { additionalProperties: true })]),
  specMarkdown: Type.Union([Type.String(), Type.Null()]),
  brainstormNotes: Type.Array(Type.String()),
  turnRuns: Type.Array(Type.Object({ stage: Type.String(), runId: Type.String() })),
  clauses: Type.Array(Type.Object({}, { additionalProperties: true })),
});

const StringListSchema = Type.Array(Type.String());

type SessionDbRow = {
  id: string;
  workspace_id: string;
  locked_by: string | null;
  banners: unknown;
  decisions: unknown;
  drift_report: unknown;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
};

function sessionOf(row: SessionDbRow): Result<EgmSessionRow> {
  const document = decodeStored(SessionDocumentSchema, row.decisions, 'spec-first session');
  if (!document.ok) {
    return document;
  }
  const banners = decodeStored(StringListSchema, row.banners, 'session banners');
  if (!banners.ok) {
    return banners;
  }
  let driftReport: EgmSessionRow['driftReport'] = null;
  if (row.drift_report !== null) {
    const drift = decodeStored(DriftReportSchema, row.drift_report, 'drift report');
    if (!drift.ok) {
      return drift;
    }
    driftReport = drift.value as EgmSessionRow['driftReport'];
  }
  const doc = document.value;
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    workItemId: doc.workItemId,
    repoSlug: doc.repoSlug,
    shadowPath: doc.shadowPath,
    state: doc.state as unknown as EgmSessionRow['state'],
    engine: doc.engine as unknown as EgmSessionRow['engine'],
    specMarkdown: doc.specMarkdown,
    brainstormNotes: doc.brainstormNotes,
    banners: banners.value,
    turnRuns: doc.turnRuns,
    lockedBy: row.locked_by,
    clauses: doc.clauses as unknown as EgmSessionRow['clauses'],
    driftReport,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
    version: row.version,
  });
}

type Columns = {
  readonly banners: JsonFragment;
  readonly receipts: JsonFragment;
  readonly document: JsonFragment;
  readonly drift: JsonFragment | null;
};

function columnsOf(row: EgmSessionRow): Result<Columns> {
  if (!isUuid(row.id)) {
    return err(appError('validation_failed', 'a session needs a UUID'));
  }
  const workspace = requireWorkspace(row.workspaceId);
  if (!workspace.ok) {
    return workspace;
  }
  const banners = jsonbOf<JsonFragment>([...row.banners]);
  const receipts = jsonbOf<JsonFragment>([...(row.engine?.receipts ?? [])]);
  const document = jsonbOf<JsonFragment>({
    workItemId: row.workItemId,
    repoSlug: row.repoSlug,
    shadowPath: row.shadowPath,
    state: row.state,
    engine: row.engine,
    specMarkdown: row.specMarkdown,
    brainstormNotes: [...row.brainstormNotes],
    turnRuns: row.turnRuns.map((turn) => ({ stage: turn.stage, runId: turn.runId })),
    clauses: [...row.clauses],
  });
  const drift = row.driftReport === null ? null : jsonbOf<JsonFragment>(row.driftReport);
  for (const encoded of [banners, receipts, document, drift]) {
    if (encoded !== null && !encoded.ok) {
      return err(appError('validation_failed', 'session state is not canonical JSON'));
    }
  }
  if (!banners.ok || !receipts.ok || !document.ok || (drift !== null && !drift.ok)) {
    return err(appError('validation_failed', 'session state is not canonical JSON'));
  }
  return ok({
    banners: banners.value,
    receipts: receipts.value,
    document: document.value,
    drift: drift === null || !drift.ok ? null : drift.value,
  });
}

const SESSION_SELECT = sql`
  SELECT id, workspace_id, locked_by, banners, decisions, drift_report, version, created_at,
         updated_at
  FROM work.egm_session
`;

/** Implementation of {@link EgmSessionRepository}; wire it with the app pool. */
export class PgEgmSessionRepository implements EgmSessionRepository {
  async insert(tx: Tx, row: EgmSessionRow): Promise<Result<void>> {
    const columns = columnsOf(row);
    if (!columns.ok) {
      return columns;
    }
    const c = columns.value;
    try {
      await sql`
        INSERT INTO work.egm_session (
          id, workspace_id, locked_by, phase, spec_path, spec_sha256, banners, receipts,
          decisions, drift_report, version, created_at, updated_at
        ) VALUES (
          ${row.id}::uuid, ${row.workspaceId}::uuid, ${row.lockedBy}, ${row.state.phase},
          ${SPEC_PATH}, ${row.state.specSha256 ?? null}, ${c.banners}, ${c.receipts},
          ${c.document}, ${c.drift}, ${row.version}, ${row.createdAt}::timestamptz,
          ${row.updatedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<EgmSessionRow | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<SessionDbRow>`${SESSION_SELECT} WHERE id = ${id}::uuid`.execute(
        txOf(tx),
      );
      const row = result.rows[0];
      return row === undefined ? ok(null) : sessionOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Reads one session of the named workspace; another workspace's id yields null. */
  async getInWorkspace(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<EgmSessionRow | null>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<SessionDbRow>`
        ${SESSION_SELECT} WHERE id = ${id}::uuid AND workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : sessionOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: Tx, row: EgmSessionRow, expectedVersion: number): Promise<Result<void>> {
    const columns = columnsOf(row);
    if (!columns.ok) {
      return columns;
    }
    const c = columns.value;
    try {
      const updated = await sql<{ id: string }>`
        UPDATE work.egm_session
        SET locked_by = ${row.lockedBy}, phase = ${row.state.phase},
            spec_sha256 = ${row.state.specSha256 ?? null}, banners = ${c.banners},
            receipts = ${c.receipts}, decisions = ${c.document}, drift_report = ${c.drift},
            version = ${row.version}, updated_at = ${row.updatedAt}::timestamptz
        WHERE id = ${row.id}::uuid AND workspace_id = ${row.workspaceId}::uuid
          AND version = ${expectedVersion}
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      const exists = await sql<{ id: string }>`
        SELECT id FROM work.egm_session
        WHERE id = ${row.id}::uuid AND workspace_id = ${row.workspaceId}::uuid
      `.execute(txOf(tx));
      return exists.rows[0] === undefined
        ? err(appError('not_found', 'session not found'))
        : err(appError('conflict', 'session changed concurrently'));
    } catch (error) {
      return errOf(error);
    }
  }
}
