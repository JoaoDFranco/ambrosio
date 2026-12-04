// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories for intake runs and the per-project intake tool allowlist. They run on
 * the app pool inside the caller's transaction.
 *
 * Intake rows carry more state than the table has columns, so the state without a column of its
 * own lives in documents inside existing JSON columns: the `spent` column holds the run
 * bookkeeping document (project, round, suggestion, input fingerprints, version), the
 * `checked_refs` column of a question holds its references and topic, and the `server` column of
 * a source holds the outcome note of a tool call that was refused or failed. Run versions are
 * compared inside that document, so a stale writer updates nothing and receives `conflict`.
 *
 * A restricted source is stored only as skipped and never with a body. A tool is approved only
 * when its capability is read, and the allowlist returns approved read tools only.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  IntakeRepository,
  IntakeRunRow,
  IntakeRunStatus,
  IntakeSourceRow,
  IntakeToolRepository,
  IntakeToolRow,
  QuestionWithTopic,
  StoredDossier,
  StoredQuestion,
  StoredSnapshot,
} from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { IntakeDossier } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

type IntakeToolEntry = {
  readonly server: string;
  readonly tool: string;
  readonly capability: IntakeToolRow['capability'];
  readonly status: IntakeToolRow['status'];
  readonly profileKey: string;
};
type DbRunStatus =
  'gathering' | 'waiting_for_me' | 'waiting_for_others' | 'confirmed' | 'stale' | 'cancelled';
type SourceClassification = NonNullable<IntakeSourceRow['classification']>;

/**
 * An intake run row, optionally carrying the owner's reason for running an imported intake below
 * deep depth. The reason is stored in its own column and is required whenever it applies.
 */
export type IntakeRunWithReason = IntakeRunRow & { readonly loweredReason?: string | null };

const InputsSchema = Type.Object({
  ticketSnapshotHash: Type.String(),
  commentsHash: Type.String(),
  answersHash: Type.String(),
  sourcesHash: Type.String(),
  brainWatermark: Type.Number(),
  repositoryShas: Type.Record(Type.String(), Type.String()),
});

const RunDocumentSchema = Type.Object({
  projectId: Type.String(),
  status: Type.String(),
  round: Type.Number(),
  suggestion: Type.Union([Type.Literal('spike'), Type.Literal('conversation'), Type.Null()]),
  deferredQuestions: Type.Number(),
  inputs: InputsSchema,
  snapshotId: Type.String(),
  snapshotHash: Type.String(),
  specHash: Type.Union([Type.String(), Type.Null()]),
  validationIssues: Type.Array(Type.String()),
  lastStalenessCheckAt: Type.Union([Type.String(), Type.Null()]),
  version: Type.Number(),
});

const BudgetSchema = Type.Object({
  depth: Type.Union([Type.Literal('baseline'), Type.Literal('standard'), Type.Literal('deep')]),
  minutes: Type.Number(),
  researchers: Type.Number(),
  spentMinutes: Type.Number(),
});

const StringListSchema = Type.Array(Type.String());

const QuestionRefsSchema = Type.Object({
  refs: Type.Array(Type.String()),
  topic: Type.String(),
});

const SourceNoteSchema = Type.Object({
  forbidden: Type.Boolean(),
  failureReason: Type.Union([Type.String(), Type.Null()]),
});

const GATHERING_FAMILY: readonly IntakeRunStatus[] = ['gathering', 'ready', 'validation_failed'];

function columnStatusOf(status: IntakeRunStatus): DbRunStatus {
  switch (status) {
    case 'gathering':
    case 'ready':
    case 'validation_failed':
      return 'gathering';
    case 'waiting':
      return 'waiting_for_me';
    case 'confirmed':
      return 'confirmed';
    case 'stale':
      return 'stale';
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

function domainStatusOf(column: DbRunStatus, recorded: string): IntakeRunStatus {
  switch (column) {
    case 'confirmed':
      return 'confirmed';
    case 'stale':
    case 'cancelled':
      return 'stale';
    case 'waiting_for_me':
    case 'waiting_for_others':
      return 'waiting';
    case 'gathering': {
      const match = GATHERING_FAMILY.find((candidate) => candidate === recorded);
      return match ?? 'gathering';
    }
    default: {
      const unreachable: never = column;
      return unreachable;
    }
  }
}

type RunDbRow = {
  id: string;
  workspace_id: string;
  work_item_id: string;
  origin: IntakeRunRow['origin'];
  depth: IntakeRunRow['depth'];
  depth_reasons: unknown;
  status: DbRunStatus;
  budget: unknown;
  spent: unknown;
  snapshot_id: string | null;
  brain_watermark: string | null;
  repo_shas: unknown;
  dossier_hash: string | null;
  confirmed_by_token: string | null;
  confirmation_path: IntakeRunRow['confirmationPath'];
  created_at: Date | string;
  updated_at: Date | string;
};

const RUN_SELECT = sql`
  SELECT r.id, w.workspace_id, r.work_item_id, r.origin, r.depth, r.depth_reasons, r.status,
         r.budget, r.spent, r.snapshot_id, r.brain_watermark, r.repo_shas, r.dossier_hash,
         r.confirmed_by_token, r.confirmation_path, r.created_at, r.updated_at
  FROM public.intake_run r
  JOIN public.work_item w ON w.id = r.work_item_id
`;

function runOf(row: RunDbRow): Result<IntakeRunRow> {
  const document = decodeStored(RunDocumentSchema, row.spent, 'intake run document');
  if (!document.ok) {
    return document;
  }
  const budget = decodeStored(BudgetSchema, row.budget, 'intake budget');
  if (!budget.ok) {
    return budget;
  }
  const reasons = decodeStored(StringListSchema, row.depth_reasons, 'depth reasons');
  if (!reasons.ok) {
    return reasons;
  }
  const repoShas = decodeStored(
    Type.Record(Type.String(), Type.String()),
    row.repo_shas,
    'repository shas',
  );
  if (!repoShas.ok) {
    return repoShas;
  }
  const doc = document.value;
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    workItemId: row.work_item_id,
    projectId: doc.projectId,
    origin: row.origin,
    depth: row.depth,
    depthReasons: reasons.value as unknown as IntakeRunRow['depthReasons'],
    budget: budget.value,
    snapshotId: row.snapshot_id ?? doc.snapshotId,
    snapshotHash: doc.snapshotHash,
    brainWatermark: row.brain_watermark === null ? 0 : Number(row.brain_watermark),
    repoShas: repoShas.value,
    status: domainStatusOf(row.status, doc.status),
    round: doc.round,
    suggestion: doc.suggestion,
    deferredQuestions: doc.deferredQuestions,
    inputs: doc.inputs,
    dossierHash: row.dossier_hash,
    specHash: doc.specHash,
    validationIssues: doc.validationIssues,
    confirmedByToken: row.confirmed_by_token,
    confirmationPath: row.confirmation_path,
    lastStalenessCheckAt:
      doc.lastStalenessCheckAt === null ? null : isoOf(doc.lastStalenessCheckAt),
    startedAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
    version: doc.version,
  });
}

type RunColumns = {
  readonly reasons: ReturnType<typeof sql>;
  readonly budget: ReturnType<typeof sql>;
  readonly document: ReturnType<typeof sql>;
  readonly shas: ReturnType<typeof sql>;
  readonly loweredReason: string | null;
};

function columnsOf(row: IntakeRunWithReason, storedReason: string | null): Result<RunColumns> {
  if (!isUuid(row.id) || !isUuid(row.workItemId)) {
    return err(appError('validation_failed', 'an intake run and its work item need UUIDs'));
  }
  if (row.origin === 'imported' && row.depth === 'baseline') {
    return err(appError('validation_failed', 'an imported intake cannot run at baseline depth'));
  }
  const requiresReason = row.origin === 'imported' && row.depth !== 'deep';
  const supplied = row.loweredReason?.trim() ?? '';
  const stored = storedReason?.trim() ?? '';
  const loweredReason = requiresReason ? (supplied.length > 0 ? supplied : stored) : '';
  if (requiresReason && loweredReason.length === 0) {
    return err(
      appError(
        'validation_failed',
        'an imported intake below deep depth needs a reason for lowering it',
      ),
    );
  }
  const reasons = jsonbOf<ReturnType<typeof sql>>([...row.depthReasons]);
  const budget = jsonbOf<ReturnType<typeof sql>>(row.budget);
  const shas = jsonbOf<ReturnType<typeof sql>>(row.repoShas);
  const document = jsonbOf<ReturnType<typeof sql>>({
    projectId: row.projectId,
    status: row.status,
    round: row.round,
    suggestion: row.suggestion,
    deferredQuestions: row.deferredQuestions,
    inputs: row.inputs,
    snapshotId: row.snapshotId,
    snapshotHash: row.snapshotHash,
    specHash: row.specHash,
    validationIssues: [...row.validationIssues],
    lastStalenessCheckAt: row.lastStalenessCheckAt,
    version: row.version,
  });
  for (const encoded of [reasons, budget, shas, document]) {
    if (!encoded.ok) {
      return encoded;
    }
  }
  if (!reasons.ok || !budget.ok || !shas.ok || !document.ok) {
    return err(appError('validation_failed', 'intake run is not canonical JSON'));
  }
  return ok({
    reasons: reasons.value,
    budget: budget.value,
    document: document.value,
    shas: shas.value,
    loweredReason: requiresReason ? loweredReason : null,
  });
}

type SnapshotJoinRow = {
  id: string;
  payload_hash: string;
  external_key: string;
  provider: string;
  fetched_at: Date | string;
  provider_fields: unknown;
  comments: unknown;
  changelog: unknown;
  links: unknown;
  external_links: unknown;
  attachments_meta: unknown;
  intake_run_id: string;
};

type QuestionDbRow = {
  id: string;
  intake_run_id: string;
  text: string;
  why: string;
  checked_refs: unknown;
  options: unknown;
  assumption: string | null;
  blocking: boolean;
  audience: StoredQuestion['audience'];
  channel: StoredQuestion['channel'];
  status: StoredQuestion['status'];
  answer: string | null;
  answered_by: string | null;
  answered_at: Date | string | null;
  round: number;
};

function questionOf(row: QuestionDbRow): Result<StoredQuestion> {
  const refs = decodeStored(QuestionRefsSchema, row.checked_refs, 'question references');
  if (!refs.ok) {
    return refs;
  }
  const options = decodeStored(StringListSchema, row.options, 'question options');
  if (!options.ok) {
    return options;
  }
  return ok({
    intakeRunId: row.intake_run_id,
    id: row.id,
    text: row.text,
    why: row.why,
    checkedRefs: refs.value.refs,
    options: options.value,
    assumption: row.assumption,
    blocking: row.blocking,
    audience: row.audience,
    channel: row.channel,
    status: row.status,
    answer: row.answer,
    answeredBy: row.answered_by,
    answeredAt: row.answered_at === null ? null : isoOf(row.answered_at),
    topic: refs.value.topic as StoredQuestion['topic'],
    round: row.round,
  });
}

type SourceDbRow = {
  id: string;
  intake_run_id: string;
  kind: string;
  ref: string;
  server: string | null;
  tool: string | null;
  query: string | null;
  result_hash: string | null;
  classification: SourceClassification | null;
  status: IntakeSourceRow['status'];
  fetched_at: Date | string;
};

function sourceOf(row: SourceDbRow): Result<IntakeSourceRow> {
  let forbidden = false;
  let failureReason: string | null = null;
  if (row.server !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.server);
    } catch {
      parsed = null;
    }
    const note = decodeStored(SourceNoteSchema, parsed, 'intake source note');
    if (!note.ok) {
      return note;
    }
    forbidden = note.value.forbidden;
    failureReason = note.value.failureReason;
  }
  return ok({
    id: row.id,
    intakeRunId: row.intake_run_id,
    kind: row.kind,
    ref: row.ref,
    tool: row.tool,
    query: row.query,
    resultHash: row.result_hash,
    classification: row.classification,
    status: row.status,
    fetchedAt: isoOf(row.fetched_at),
    forbidden,
    failureReason,
  });
}

/** Implementation of {@link IntakeRepository}; wire it with the app pool. */
export class PgIntakeRepository implements IntakeRepository {
  async createRun(tx: Tx, row: IntakeRunWithReason): Promise<Result<void>> {
    const columns = columnsOf(row, null);
    if (!columns.ok) {
      return columns;
    }
    const c = columns.value;
    try {
      await sql`
        INSERT INTO public.intake_run (
          id, work_item_id, origin, depth, depth_reasons, depth_lowered_reason, status, budget,
          spent, snapshot_id, brain_watermark, repo_shas, dossier_hash, confirmed_by_token,
          confirmation_path, created_at, updated_at
        ) VALUES (
          ${row.id}::uuid, ${row.workItemId}::uuid, ${row.origin}, ${row.depth}, ${c.reasons},
          ${c.loweredReason}, ${columnStatusOf(row.status)}, ${c.budget}, ${c.document},
          (SELECT s.id FROM public.ticket_source_snapshot s WHERE s.id::text = ${row.snapshotId}),
          ${String(row.brainWatermark)}, ${c.shas}, ${row.dossierHash},
          ${row.confirmedByToken}::uuid, ${row.confirmationPath}, ${row.startedAt}::timestamptz,
          ${row.updatedAt}::timestamptz
        )
      `.execute(txOf(tx));
      await sql`
        UPDATE public.work_item SET latest_intake_id = ${row.id}::uuid
        WHERE id = ${row.workItemId}::uuid AND workspace_id = ${row.workspaceId}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getRun(tx: Tx, id: string): Promise<Result<IntakeRunRow | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<RunDbRow>`${RUN_SELECT} WHERE r.id = ${id}::uuid`.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : runOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<IntakeRunRow | null>> {
    if (!isUuid(workItemId)) {
      return ok(null);
    }
    try {
      const result = await sql<RunDbRow>`
        ${RUN_SELECT}
        WHERE r.work_item_id = ${workItemId}::uuid
        ORDER BY (r.id = w.latest_intake_id) DESC, r.created_at DESC, r.id
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : runOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async updateRun(
    tx: Tx,
    row: IntakeRunWithReason,
    expectedVersion: number,
  ): Promise<Result<void>> {
    try {
      const existing = await sql<{ depth_lowered_reason: string | null }>`
        SELECT depth_lowered_reason FROM public.intake_run WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      const columns = columnsOf(row, existing.rows[0]?.depth_lowered_reason ?? null);
      if (!columns.ok) {
        return columns;
      }
      const c = columns.value;
      const updated = await sql<{ id: string }>`
        UPDATE public.intake_run
        SET origin = ${row.origin}, depth = ${row.depth}, depth_reasons = ${c.reasons},
            depth_lowered_reason = ${c.loweredReason}, status = ${columnStatusOf(row.status)},
            budget = ${c.budget}, spent = ${c.document},
            brain_watermark = ${String(row.brainWatermark)}, repo_shas = ${c.shas},
            dossier_hash = ${row.dossierHash}, confirmed_by_token = ${row.confirmedByToken}::uuid,
            confirmation_path = ${row.confirmationPath},
            updated_at = ${row.updatedAt}::timestamptz
        WHERE id = ${row.id}::uuid AND (spent->>'version')::int = ${expectedVersion}
          AND (
            ${row.status} <> 'confirmed'
            OR (status <> 'stale' AND dossier_hash IS NOT DISTINCT FROM ${row.dossierHash})
          )
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      const exists = await sql<{ status: string; dossier_hash: string | null; version: number }>`
        SELECT status, dossier_hash, (spent->>'version')::int AS version
        FROM public.intake_run WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      const found = exists.rows[0];
      if (found === undefined) {
        return err(appError('not_found', 'intake run not found'));
      }
      if (
        found.version === expectedVersion &&
        row.status === 'confirmed' &&
        (found.status === 'stale' || found.dossier_hash !== row.dossierHash)
      ) {
        return err(appError('stale', 'the dossier changed before the intake was confirmed'));
      }
      return err(appError('conflict', 'intake run changed concurrently'));
    } catch (error) {
      return errOf(error);
    }
  }

  async saveSnapshot(tx: Tx, row: StoredSnapshot): Promise<Result<void>> {
    if (!isUuid(row.id) || !isUuid(row.intakeRunId)) {
      return err(appError('validation_failed', 'a snapshot and its intake run need UUIDs'));
    }
    const snapshot = row.snapshot;
    const parts = [
      jsonbOf<ReturnType<typeof sql>>(snapshot.providerFields),
      jsonbOf<ReturnType<typeof sql>>(snapshot.comments),
      jsonbOf<ReturnType<typeof sql>>(snapshot.changelog),
      jsonbOf<ReturnType<typeof sql>>(snapshot.links),
      jsonbOf<ReturnType<typeof sql>>(snapshot.externalLinks),
      jsonbOf<ReturnType<typeof sql>>(snapshot.attachmentsMeta),
    ];
    const encoded: ReturnType<typeof sql>[] = [];
    for (const part of parts) {
      if (!part.ok) {
        return part;
      }
      encoded.push(part.value);
    }
    const [fields, comments, changelog, links, externalLinks, attachments] = encoded;
    try {
      await sql`
        INSERT INTO public.ticket_source_snapshot (
          id, external_key, provider, fetched_at, payload_hash, provider_fields, comments,
          changelog, links, external_links, attachments_meta, classification
        ) VALUES (
          ${row.id}::uuid, ${snapshot.externalKey}, ${snapshot.provider}, ${snapshot.fetchedAt},
          ${row.payloadHash}, ${fields}, ${comments}, ${changelog}, ${links}, ${externalLinks},
          ${attachments}, 'confidential'
        )
        ON CONFLICT (external_key, payload_hash) DO NOTHING
      `.execute(txOf(tx));
      const linked = await sql<{ id: string }>`
        UPDATE public.intake_run
        SET snapshot_id = (
          SELECT s.id FROM public.ticket_source_snapshot s
          WHERE s.external_key = ${snapshot.externalKey} AND s.payload_hash = ${row.payloadHash}
        )
        WHERE id = ${row.intakeRunId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return linked.rows[0] === undefined
        ? err(appError('not_found', 'intake run not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getSnapshot(tx: Tx, intakeRunId: string): Promise<Result<StoredSnapshot | null>> {
    if (!isUuid(intakeRunId)) {
      return ok(null);
    }
    try {
      const result = await sql<SnapshotJoinRow>`
        SELECT s.id, s.payload_hash, s.external_key, s.provider, s.fetched_at, s.provider_fields,
               s.comments, s.changelog, s.links, s.external_links, s.attachments_meta,
               r.id AS intake_run_id
        FROM public.intake_run r
        JOIN public.ticket_source_snapshot s ON s.id = r.snapshot_id
        WHERE r.id = ${intakeRunId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return ok({
        id: row.id,
        intakeRunId: row.intake_run_id,
        payloadHash: row.payload_hash,
        snapshot: {
          provider: row.provider,
          externalKey: row.external_key,
          fetchedAt: new Date(isoOf(row.fetched_at)),
          payloadHash: row.payload_hash,
          providerFields: row.provider_fields,
          comments: row.comments,
          changelog: row.changelog,
          links: row.links,
          externalLinks: row.external_links,
          attachmentsMeta: row.attachments_meta,
        },
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async addSource(tx: Tx, row: IntakeSourceRow): Promise<Result<void>> {
    if (!isUuid(row.id) || !isUuid(row.intakeRunId)) {
      return err(appError('validation_failed', 'a source and its intake run need UUIDs'));
    }
    if (row.classification === 'restricted' && row.status !== 'skipped') {
      return err(appError('validation_failed', 'a restricted source is recorded as skipped only'));
    }
    const note =
      row.forbidden || row.failureReason !== null
        ? JSON.stringify({ forbidden: row.forbidden, failureReason: row.failureReason })
        : null;
    try {
      await sql`
        INSERT INTO public.intake_source (
          id, intake_run_id, kind, ref, server, tool, query, result_hash, classification, status,
          fetched_at
        ) VALUES (
          ${row.id}::uuid, ${row.intakeRunId}::uuid, ${row.kind}, ${row.ref}, ${note}, ${row.tool},
          ${row.query}, ${row.resultHash}, ${row.classification}, ${row.status},
          ${row.fetchedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listSources(tx: Tx, intakeRunId: string): Promise<Result<readonly IntakeSourceRow[]>> {
    if (!isUuid(intakeRunId)) {
      return ok([]);
    }
    try {
      const result = await sql<SourceDbRow>`
        SELECT id, intake_run_id, kind, ref, server, tool, query, result_hash, classification,
               status, fetched_at
        FROM public.intake_source
        WHERE intake_run_id = ${intakeRunId}::uuid
        ORDER BY fetched_at, created_at, id
      `.execute(txOf(tx));
      const rows: IntakeSourceRow[] = [];
      for (const row of result.rows) {
        const mapped = sourceOf(row);
        if (!mapped.ok) {
          return mapped;
        }
        rows.push(mapped.value);
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async saveQuestions(
    tx: Tx,
    intakeRunId: string,
    round: number,
    qs: readonly QuestionWithTopic[],
  ): Promise<Result<void>> {
    if (!isUuid(intakeRunId)) {
      return err(appError('validation_failed', 'an intake run needs a UUID'));
    }
    if (!Number.isInteger(round) || round < 1) {
      return err(appError('validation_failed', 'a question round starts at 1'));
    }
    try {
      for (const question of qs) {
        if (!isUuid(question.id)) {
          return err(appError('validation_failed', 'a question needs a UUID'));
        }
        const refs = jsonbOf<ReturnType<typeof sql>>({
          refs: [...question.checkedRefs],
          topic: question.topic,
        });
        const options = jsonbOf<ReturnType<typeof sql>>([...question.options]);
        if (!refs.ok) {
          return refs;
        }
        if (!options.ok) {
          return options;
        }
        await sql`
          INSERT INTO public.intake_question (
            id, intake_run_id, text, why, checked_refs, options, assumption, blocking, audience,
            channel, status, answer, answered_by, answered_at, round, created_at
          ) VALUES (
            ${question.id}::uuid, ${intakeRunId}::uuid, ${question.text}, ${question.why},
            ${refs.value}, ${options.value}, ${question.assumption}, ${question.blocking},
            ${question.audience}, ${question.channel}, ${question.status}, ${question.answer},
            ${question.answeredBy}, ${question.answeredAt}::timestamptz, ${round},
            clock_timestamp()
          )
          ON CONFLICT (id) DO UPDATE SET
            text = EXCLUDED.text, why = EXCLUDED.why, checked_refs = EXCLUDED.checked_refs,
            options = EXCLUDED.options, assumption = EXCLUDED.assumption,
            blocking = EXCLUDED.blocking, audience = EXCLUDED.audience,
            channel = EXCLUDED.channel, status = EXCLUDED.status, answer = EXCLUDED.answer,
            answered_by = EXCLUDED.answered_by, answered_at = EXCLUDED.answered_at
          WHERE public.intake_question.intake_run_id = EXCLUDED.intake_run_id
        `.execute(txOf(tx));
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listQuestions(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredQuestion[]>> {
    if (!isUuid(intakeRunId)) {
      return ok([]);
    }
    try {
      const result = await sql<QuestionDbRow>`
        SELECT id, intake_run_id, text, why, checked_refs, options, assumption, blocking, audience,
               channel, status, answer, answered_by, answered_at, round
        FROM public.intake_question
        WHERE intake_run_id = ${intakeRunId}::uuid
        ORDER BY round, created_at, id
      `.execute(txOf(tx));
      const rows: StoredQuestion[] = [];
      for (const row of result.rows) {
        const mapped = questionOf(row);
        if (!mapped.ok) {
          return mapped;
        }
        rows.push(mapped.value);
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async saveDossier(
    tx: Tx,
    intakeRunId: string,
    dossier: StoredDossier['dossier'],
    hash: string,
  ): Promise<Result<void>> {
    if (!isUuid(intakeRunId)) {
      return err(appError('validation_failed', 'an intake run needs a UUID'));
    }
    if (hash.trim().length === 0) {
      return err(appError('validation_failed', 'a dossier needs a hash'));
    }
    const encoded = jsonbOf<ReturnType<typeof sql>>(dossier);
    if (!encoded.ok) {
      return encoded;
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.intake_run
        SET dossier_json = ${encoded.value}, dossier_hash = ${hash}, updated_at = now()
        WHERE id = ${intakeRunId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'intake run not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getDossier(tx: Tx, intakeRunId: string): Promise<Result<StoredDossier | null>> {
    if (!isUuid(intakeRunId)) {
      return ok(null);
    }
    try {
      const result = await sql<{ dossier_json: unknown; dossier_hash: string | null }>`
        SELECT dossier_json, dossier_hash FROM public.intake_run WHERE id = ${intakeRunId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined || row.dossier_json === null || row.dossier_hash === null) {
        return ok(null);
      }
      const dossier = decodeStored(IntakeDossier, row.dossier_json, 'intake dossier');
      return dossier.ok ? ok({ dossier: dossier.value, hash: row.dossier_hash }) : dossier;
    } catch (error) {
      return errOf(error);
    }
  }
}

type ToolDbRow = {
  id: string;
  profile: string;
  server: string;
  tool: string;
  capability: IntakeToolRow['capability'];
  status: IntakeToolRow['status'];
  last_seen_at: Date | string;
};

function toolOf(row: ToolDbRow): IntakeToolRow {
  return {
    id: row.id,
    projectId: row.profile,
    server: row.server,
    tool: row.tool,
    capability: row.capability,
    status: row.status,
    description: null,
    lastSeenAt: isoOf(row.last_seen_at),
  };
}

const TOOL_COLUMNS = sql`
  id, profile, server, tool, capability, status, coalesce(last_seen_at, created_at) AS last_seen_at
`;

/** Implementation of {@link IntakeToolRepository}; the profile column holds the project id. */
export class PgIntakeToolRepository implements IntakeToolRepository {
  async list(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolRow[]>> {
    if (projectId.trim().length === 0) {
      return err(appError('validation_failed', 'a project id must not be empty'));
    }
    try {
      const result = await sql<ToolDbRow>`
        SELECT ${TOOL_COLUMNS} FROM public.intake_tool
        WHERE profile = ${projectId}
        ORDER BY server, tool
      `.execute(txOf(tx));
      return ok(result.rows.map(toolOf));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<IntakeToolRow | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<ToolDbRow>`
        SELECT ${TOOL_COLUMNS} FROM public.intake_tool WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : toolOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async upsertSuggested(tx: Tx, row: IntakeToolRow): Promise<Result<void>> {
    if (!isUuid(row.id)) {
      return err(appError('validation_failed', 'a tool needs a UUID'));
    }
    if (row.projectId.trim().length === 0) {
      return err(appError('validation_failed', 'a project id must not be empty'));
    }
    try {
      await sql`
        INSERT INTO public.intake_tool (id, server, tool, capability, profile, status, last_seen_at)
        VALUES (
          ${row.id}::uuid, ${row.server}, ${row.tool}, ${row.capability}, ${row.projectId},
          'suggested', ${row.lastSeenAt}::timestamptz
        )
        ON CONFLICT (server, tool, profile) DO UPDATE
        SET last_seen_at = EXCLUDED.last_seen_at, updated_at = now(),
            status = CASE
              WHEN public.intake_tool.status = 'approved'
                AND public.intake_tool.capability = 'read'
                AND EXCLUDED.capability <> 'read' THEN 'suggested'
              ELSE public.intake_tool.status
            END,
            decided_at = CASE
              WHEN public.intake_tool.status = 'approved'
                AND public.intake_tool.capability = 'read'
                AND EXCLUDED.capability <> 'read' THEN NULL
              ELSE public.intake_tool.decided_at
            END,
            capability = EXCLUDED.capability
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async decide(
    tx: Tx,
    id: string,
    status: 'approved' | 'denied',
    at: IntakeToolRow['lastSeenAt'],
  ): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'intake tool not found'));
    }
    try {
      const found = await sql<{ capability: IntakeToolRow['capability'] }>`
        SELECT capability FROM public.intake_tool WHERE id = ${id}::uuid FOR UPDATE
      `.execute(txOf(tx));
      const current = found.rows[0];
      if (current === undefined) {
        return err(appError('not_found', 'intake tool not found'));
      }
      if (status === 'approved' && current.capability !== 'read') {
        return err(
          appError('invariant_violated', 'only a tool with read capability can be approved'),
        );
      }
      await sql`
        UPDATE public.intake_tool
        SET status = ${status}, decided_at = ${at}::timestamptz, updated_at = now()
        WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async approvedFor(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolEntry[]>> {
    if (projectId.trim().length === 0) {
      return err(appError('validation_failed', 'a project id must not be empty'));
    }
    try {
      const result = await sql<ToolDbRow>`
        SELECT ${TOOL_COLUMNS} FROM public.intake_tool
        WHERE profile = ${projectId} AND status = 'approved' AND capability = 'read'
        ORDER BY server, tool
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          server: row.server,
          tool: row.tool,
          capability: row.capability,
          status: row.status,
          profileKey: row.profile,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}
