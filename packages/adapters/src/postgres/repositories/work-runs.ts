// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories for runs, run steps, gates, notes, context manifests and branch locks.
 * They run on the app pool inside the caller's transaction.
 *
 * A run is created only from an approved plan whose hash matches the plan hash the run records;
 * the plan row is read with a shared lock in the same transaction. A run without a plan may
 * only hold read-only agent steps. An agent step must pin the
 * blueprint key, version and content hash it runs. Run and step state without a column of its
 * own lives in a document inside an existing JSON column (`usage` of a run, `artifacts` of a
 * step, `anchor` of a note) together with a version counter that updates compare, so a stale
 * writer changes nothing and receives `conflict`. A context manifest is written once per step
 * and has no update path. Branch locks are exclusive per repository and branch until released.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BranchLockRepository,
  NoteAnchor,
  RunFilter,
  RunNote,
  RunRepository,
  StoredRun,
  StoredRunStep,
} from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { ContextManifestV2 } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

type Gate = NonNullable<
  Awaited<ReturnType<RunRepository['getGate']>> extends Result<infer G> ? G : never
>;
type BranchLock = NonNullable<
  Awaited<ReturnType<BranchLockRepository['holder']>> extends Result<infer L> ? L : never
>;
type JsonFragment = ReturnType<typeof sql>;

const TERMINAL_RUN_STATES: readonly string[] = ['succeeded', 'failed', 'cancelled'];
const TERMINAL_STEP_STATES: readonly string[] = ['succeeded', 'failed', 'cancelled', 'skipped'];

const RunDocumentSchema = Type.Object({
  stepOrder: Type.Array(Type.String()),
  ticketKey: Type.String(),
  title: Type.String(),
  repo: Type.Union([Type.String(), Type.Null()]),
  codeRoot: Type.String(),
  harness: Type.String(),
  timeoutSec: Type.Number(),
  runDir: Type.Union([Type.String(), Type.Null()]),
  version: Type.Number(),
});

const StepDocumentSchema = Type.Object({
  resolvedMode: Type.Union([Type.String(), Type.Null()]),
  action: Type.Union([Type.String(), Type.Null()]),
  readOnly: Type.Boolean(),
  version: Type.Number(),
  role: Type.String(),
  compiledHash: Type.Union([Type.String(), Type.Null()]),
  bundleContentHash: Type.Union([Type.String(), Type.Null()]),
  policyBundleHash: Type.Union([Type.String(), Type.Null()]),
  brainWatermark: Type.Union([Type.Number(), Type.Null()]),
  errorCode: Type.Union([Type.String(), Type.Null()]),
  errorMessage: Type.Union([Type.String(), Type.Null()]),
  usage: Type.Object({
    turns: Type.Number(),
    inputTokens: Type.Number(),
    outputTokens: Type.Number(),
  }),
  artifacts: Type.Array(Type.Object({ path: Type.String(), sha256: Type.String() })),
});

const NoteDocumentSchema = Type.Object({
  anchor: Type.Object({ kind: Type.String() }, { additionalProperties: true }),
  consumedByStepId: Type.Union([Type.String(), Type.Null()]),
});

function encode(value: unknown, what: string): Result<JsonFragment> {
  const encoded = jsonbOf<JsonFragment>(value);
  return encoded.ok ? encoded : err(appError('validation_failed', `${what} is not canonical JSON`));
}

type RunDbRow = {
  id: string;
  workspace_id: string;
  work_item_id: string;
  workflow_key: string;
  workflow_version: string;
  plan_id: string | null;
  plan_hash: string | null;
  status: StoredRun['status'];
  runner: string;
  worktree_path: string | null;
  branch: string | null;
  pinned_watermark: string | null;
  usage: unknown;
  created_at: Date | string;
  updated_at: Date | string;
};

type StepDbRow = {
  id: string;
  run_id: string;
  name: string;
  kind: StoredRunStep['kind'];
  status: StoredRunStep['status'];
  blueprint_key: string | null;
  blueprint_version: string | null;
  blueprint_hash: string | null;
  harness: StoredRunStep['harness'];
  artifacts: unknown;
  created_at: Date | string;
};

const RUN_SELECT = sql`
  SELECT r.id, w.workspace_id, r.work_item_id, r.workflow_key, r.workflow_version, r.plan_id,
         r.plan_hash, r.status, r.runner, r.worktree_path, r.branch, r.pinned_watermark, r.usage,
         r.created_at, r.updated_at
  FROM public.run r
  JOIN public.work_item w ON w.id = r.work_item_id
`;

function stepOf(row: StepDbRow): Result<StoredRunStep> {
  const document = decodeStored(StepDocumentSchema, row.artifacts, 'run step document');
  if (!document.ok) {
    return document;
  }
  const doc = document.value;
  return ok({
    id: row.id,
    runId: row.run_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    blueprintKey: row.blueprint_key,
    blueprintVersion: row.blueprint_version,
    blueprintHash: row.blueprint_hash,
    resolvedMode: doc.resolvedMode,
    action: doc.action,
    readOnly: doc.readOnly,
    version: doc.version,
    role: doc.role,
    harness: row.harness,
    compiledHash: doc.compiledHash,
    bundleContentHash: doc.bundleContentHash,
    policyBundleHash: doc.policyBundleHash,
    brainWatermark: doc.brainWatermark,
    errorCode: doc.errorCode as StoredRunStep['errorCode'],
    errorMessage: doc.errorMessage,
    usage: doc.usage,
    artifacts: doc.artifacts,
  });
}

function runOf(row: RunDbRow, stepRows: readonly StepDbRow[]): Result<StoredRun> {
  const document = decodeStored(RunDocumentSchema, row.usage, 'run document');
  if (!document.ok) {
    return document;
  }
  const doc = document.value;
  const steps: StoredRunStep[] = [];
  for (const stepRow of stepRows) {
    const step = stepOf(stepRow);
    if (!step.ok) {
      return step;
    }
    steps.push(step.value);
  }
  const position = (id: string): number => {
    const index = doc.stepOrder.indexOf(id);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  steps.sort((left, right) => position(left.id) - position(right.id));
  return ok({
    id: row.id,
    workItemId: row.work_item_id,
    workflowKey: row.workflow_key,
    workflowVersion: row.workflow_version,
    planId: row.plan_id,
    planHash: row.plan_hash,
    status: row.status,
    runner: row.runner,
    stepOrder: doc.stepOrder,
    workspaceId: row.workspace_id,
    ticketKey: doc.ticketKey,
    title: doc.title,
    repo: doc.repo,
    codeRoot: doc.codeRoot,
    worktreePath: row.worktree_path,
    branch: row.branch,
    harness: doc.harness as StoredRun['harness'],
    timeoutSec: doc.timeoutSec,
    pinnedWatermark: row.pinned_watermark === null ? null : Number(row.pinned_watermark),
    runDir: doc.runDir,
    steps,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
    version: doc.version,
  });
}

function runDocumentOf(run: StoredRun): Result<JsonFragment> {
  return encode(
    {
      stepOrder: [...run.stepOrder],
      ticketKey: run.ticketKey,
      title: run.title,
      repo: run.repo,
      codeRoot: run.codeRoot,
      harness: run.harness,
      timeoutSec: run.timeoutSec,
      runDir: run.runDir,
      version: run.version,
    },
    'run document',
  );
}

function stepDocumentOf(step: StoredRunStep): Result<JsonFragment> {
  return encode(
    {
      resolvedMode: step.resolvedMode,
      action: step.action,
      readOnly: step.readOnly,
      version: step.version,
      role: step.role,
      compiledHash: step.compiledHash,
      bundleContentHash: step.bundleContentHash,
      policyBundleHash: step.policyBundleHash,
      brainWatermark: step.brainWatermark,
      errorCode: step.errorCode,
      errorMessage: step.errorMessage,
      usage: step.usage,
      artifacts: step.artifacts.map((artifact) => ({
        path: artifact.path,
        sha256: artifact.sha256,
      })),
    },
    'step document',
  );
}

function checkStep(step: StoredRunStep): Result<void> {
  if (!isUuid(step.id) || !isUuid(step.runId)) {
    return err(appError('validation_failed', 'a run step and its run need UUIDs'));
  }
  if (step.kind === 'agent') {
    const pinned = [step.blueprintKey, step.blueprintVersion, step.blueprintHash];
    if (pinned.some((value) => value === null || value.trim().length === 0)) {
      return err(
        appError('validation_failed', 'an agent step pins a blueprint key, version and hash'),
      );
    }
  }
  return ok(undefined);
}

async function insertStep(tx: Tx, step: StoredRunStep, position: number): Promise<Result<void>> {
  const checked = checkStep(step);
  if (!checked.ok) {
    return checked;
  }
  const document = stepDocumentOf(step);
  if (!document.ok) {
    return document;
  }
  await sql`
    INSERT INTO public.run_step (
      id, run_id, name, kind, blueprint_key, blueprint_version, blueprint_hash, status, harness,
      artifacts, created_at
    ) VALUES (
      ${step.id}::uuid, ${step.runId}::uuid, ${step.name}, ${step.kind}, ${step.blueprintKey},
      ${step.blueprintVersion}, ${step.blueprintHash}, ${step.status}, ${step.harness},
      ${document.value}, clock_timestamp() + (${position} * interval '1 microsecond')
    )
  `.execute(txOf(tx));
  return ok(undefined);
}

/** Implementation of {@link RunRepository}; wire it with the app pool. */
export class PgRunRepository implements RunRepository {
  async insert(tx: Tx, run: StoredRun): Promise<Result<void>> {
    if (!isUuid(run.id) || !isUuid(run.workItemId)) {
      return err(appError('validation_failed', 'a run and its work item need UUIDs'));
    }
    if (run.planId !== null && !isUuid(run.planId)) {
      return err(appError('validation_failed', 'a plan id must be a UUID'));
    }
    for (const step of run.steps) {
      const checked = checkStep(step);
      if (!checked.ok) {
        return checked;
      }
    }
    const document = runDocumentOf(run);
    if (!document.ok) {
      return document;
    }
    if (run.planId === null) {
      const writes = run.steps.some((entry) => entry.kind === 'agent' && !entry.readOnly);
      if (run.planHash !== null || writes) {
        return err(
          appError(
            'precondition_failed',
            'a run without a plan may only hold read-only agent steps and records no plan hash',
          ),
        );
      }
    }
    try {
      if (run.planId !== null) {
        const plan = await sql<{ status: string; plan_hash: string }>`
          SELECT status, plan_hash FROM public.orchestration_plan
          WHERE id = ${run.planId}::uuid
          FOR SHARE
        `.execute(txOf(tx));
        const row = plan.rows[0];
        if (row === undefined || row.status !== 'approved' || row.plan_hash !== run.planHash) {
          return err(
            appError(
              'precondition_failed',
              'a run needs an approved plan with the plan hash the run records',
            ),
          );
        }
      }
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.run (
          id, work_item_id, workflow_key, workflow_version, plan_id, plan_hash, status, runner,
          worktree_path, branch, pinned_watermark, usage, created_at, updated_at
        )
        SELECT ${run.id}::uuid, w.id, ${run.workflowKey}, ${run.workflowVersion},
               ${run.planId}::uuid, ${run.planHash}, ${run.status}, ${run.runner},
               ${run.worktreePath}, ${run.branch}, ${run.pinnedWatermark}, ${document.value},
               ${run.createdAt}::timestamptz, ${run.updatedAt}::timestamptz
        FROM public.work_item w
        WHERE w.id = ${run.workItemId}::uuid AND w.workspace_id = ${run.workspaceId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      if (inserted.rows[0] === undefined) {
        return err(appError('not_found', 'work item not found in this workspace'));
      }
      let position = 0;
      for (const step of run.steps) {
        const stored = await insertStep(tx, step, position);
        if (!stored.ok) {
          return stored;
        }
        position += 1;
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<StoredRun | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    const loaded = await this.load(tx, sql`WHERE r.id = ${id}::uuid`);
    return loaded.ok ? ok(loaded.value[0] ?? null) : loaded;
  }

  async getByStepId(tx: Tx, stepId: string): Promise<Result<StoredRun | null>> {
    if (!isUuid(stepId)) {
      return ok(null);
    }
    const loaded = await this.load(
      tx,
      sql`WHERE r.id = (SELECT s.run_id FROM public.run_step s WHERE s.id = ${stepId}::uuid)`,
    );
    return loaded.ok ? ok(loaded.value[0] ?? null) : loaded;
  }

  async list(tx: Tx, filter: RunFilter): Promise<Result<readonly StoredRun[]>> {
    if (filter.workItemId !== undefined && !isUuid(filter.workItemId)) {
      return ok([]);
    }
    const byItem =
      filter.workItemId === undefined
        ? sql``
        : sql` AND r.work_item_id = ${filter.workItemId}::uuid`;
    const byStatus =
      filter.statuses === undefined
        ? sql``
        : sql` AND r.status = ANY(${sql.val([...filter.statuses])}::text[])`;
    return this.load(tx, sql`WHERE true${byItem}${byStatus}`);
  }

  async updateRun(tx: Tx, run: StoredRun, expectedVersion: number): Promise<Result<void>> {
    if (!isUuid(run.id)) {
      return err(appError('not_found', 'run not found'));
    }
    const document = runDocumentOf(run);
    if (!document.ok) {
      return document;
    }
    const terminal = TERMINAL_RUN_STATES.includes(run.status);
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.run
        SET status = ${run.status}, runner = ${run.runner}, worktree_path = ${run.worktreePath},
            branch = ${run.branch}, usage = ${document.value},
            started_at = CASE
              WHEN ${run.status} <> 'queued' THEN coalesce(started_at, ${run.updatedAt}::timestamptz)
              ELSE started_at
            END,
            finished_at = CASE
              WHEN ${terminal} THEN coalesce(finished_at, ${run.updatedAt}::timestamptz)
              ELSE finished_at
            END,
            updated_at = ${run.updatedAt}::timestamptz
        WHERE id = ${run.id}::uuid AND (usage->>'version')::int = ${expectedVersion}
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      return this.missingOrConflict(tx, 'public.run', run.id, 'run');
    } catch (error) {
      return errOf(error);
    }
  }

  async updateStep(tx: Tx, step: StoredRunStep, expectedVersion: number): Promise<Result<void>> {
    if (!isUuid(step.id)) {
      return err(appError('not_found', 'step not found'));
    }
    const checked = checkStep(step);
    if (!checked.ok) {
      return checked;
    }
    const document = stepDocumentOf(step);
    if (!document.ok) {
      return document;
    }
    const terminal = TERMINAL_STEP_STATES.includes(step.status);
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.run_step
        SET status = ${step.status}, harness = ${step.harness}, name = ${step.name},
            blueprint_key = ${step.blueprintKey}, blueprint_version = ${step.blueprintVersion},
            blueprint_hash = ${step.blueprintHash}, artifacts = ${document.value},
            started_at = CASE
              WHEN ${step.status} NOT IN ('queued', 'skipped') THEN coalesce(started_at, now())
              ELSE started_at
            END,
            finished_at = CASE WHEN ${terminal} THEN coalesce(finished_at, now()) ELSE finished_at END,
            updated_at = now()
        WHERE id = ${step.id}::uuid AND run_id = ${step.runId}::uuid
          AND (artifacts->>'version')::int = ${expectedVersion}
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      return this.missingOrConflict(tx, 'public.run_step', step.id, 'step');
    } catch (error) {
      return errOf(error);
    }
  }

  async insertGate(tx: Tx, gate: Gate): Promise<Result<void>> {
    if (!isUuid(gate.id) || !isUuid(gate.runId) || !isUuid(gate.stepId)) {
      return err(appError('validation_failed', 'a gate, its run and its step need UUIDs'));
    }
    try {
      await sql`
        INSERT INTO public.gate (
          id, run_id, step_id, kind, status, decided_by, decided_at, comment, approval_id,
          created_at
        ) VALUES (
          ${gate.id}::uuid, ${gate.runId}::uuid, ${gate.stepId}::uuid, ${gate.kind}, ${gate.status},
          ${gate.decidedBy}, ${gate.decidedAt}, ${gate.comment}, ${gate.approvalId}::uuid,
          ${gate.createdAt}
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getGate(tx: Tx, id: string): Promise<Result<Gate | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<GateDbRow>`
        SELECT id, run_id, step_id, kind, status, decided_by, decided_at, comment, approval_id,
               created_at
        FROM public.gate WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return ok(gateOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async updateGate(tx: Tx, gate: Gate): Promise<Result<void>> {
    if (!isUuid(gate.id)) {
      return err(appError('not_found', 'gate not found'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.gate
        SET status = ${gate.status}, decided_by = ${gate.decidedBy}, decided_at = ${gate.decidedAt},
            comment = ${gate.comment}, approval_id = ${gate.approvalId}::uuid, updated_at = now()
        WHERE id = ${gate.id}::uuid
          AND (
            status = 'pending'
            OR (
              status = ${gate.status}
              AND decided_by IS NOT DISTINCT FROM ${gate.decidedBy}::text
              AND decided_at IS NOT DISTINCT FROM ${gate.decidedAt}::timestamptz
              AND comment IS NOT DISTINCT FROM ${gate.comment}::text
              AND approval_id IS NOT DISTINCT FROM ${gate.approvalId}::uuid
            )
          )
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return ok(undefined);
      }
      return this.missingOrConflict(tx, 'public.gate', gate.id, 'gate');
    } catch (error) {
      return errOf(error);
    }
  }

  async insertNote(tx: Tx, note: RunNote): Promise<Result<void>> {
    if (!isUuid(note.id) || !isUuid(note.workspaceId)) {
      return err(appError('validation_failed', 'a note and its workspace need UUIDs'));
    }
    const anchor = note.anchor;
    const ids = anchorIds(anchor);
    if (!ids.every(isUuid)) {
      return err(appError('validation_failed', 'a note anchor needs UUID references'));
    }
    const document = encode({ anchor, consumedByStepId: note.consumedByStepId }, 'note anchor');
    if (!document.ok) {
      return document;
    }
    const runId = anchor.kind === 'work_item' ? null : anchor.runId;
    const stepId = anchor.kind === 'step' ? anchor.stepId : null;
    try {
      const inserted =
        anchor.kind === 'work_item'
          ? await sql<{ id: string }>`
              INSERT INTO public.note (
                id, work_item_id, run_id, step_id, anchor, kind, body, author, created_at
              )
              SELECT ${note.id}::uuid, w.id, NULL, NULL, ${document.value}, ${note.kind},
                     ${note.text}, ${note.author}, ${note.createdAt}::timestamptz
              FROM public.work_item w
              WHERE w.id = ${anchor.workItemId}::uuid AND w.workspace_id = ${note.workspaceId}::uuid
              RETURNING id
            `.execute(txOf(tx))
          : await sql<{ id: string }>`
              INSERT INTO public.note (
                id, work_item_id, run_id, step_id, anchor, kind, body, author, created_at
              )
              SELECT ${note.id}::uuid, r.work_item_id, r.id, ${stepId}::uuid, ${document.value},
                     ${note.kind}, ${note.text}, ${note.author}, ${note.createdAt}::timestamptz
              FROM public.run r
              JOIN public.work_item w ON w.id = r.work_item_id
              WHERE r.id = ${runId}::uuid AND w.workspace_id = ${note.workspaceId}::uuid
              RETURNING id
            `.execute(txOf(tx));
      return inserted.rows[0] === undefined
        ? err(appError('not_found', 'the note anchor does not exist in this workspace'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async pendingInstructions(tx: Tx, runId: string): Promise<Result<readonly RunNote[]>> {
    if (!isUuid(runId)) {
      return ok([]);
    }
    try {
      const result = await sql<NoteDbRow>`
        SELECT n.id, w.workspace_id, n.kind, n.body, n.author, n.anchor, n.created_at
        FROM public.note n
        JOIN public.work_item w ON w.id = n.work_item_id
        JOIN public.run r ON r.id = ${runId}::uuid
        WHERE n.kind = 'instruction'
          AND n.anchor->>'consumedByStepId' IS NULL
          AND (
            (n.anchor->'anchor'->>'kind' = 'work_item' AND n.work_item_id = r.work_item_id)
            OR n.run_id = r.id
          )
        ORDER BY n.created_at, n.id
      `.execute(txOf(tx));
      const notes: RunNote[] = [];
      for (const row of result.rows) {
        const note = noteOf(row);
        if (!note.ok) {
          return note;
        }
        notes.push(note.value);
      }
      return ok(notes);
    } catch (error) {
      return errOf(error);
    }
  }

  async markInstructionsConsumed(
    tx: Tx,
    noteIds: readonly string[],
    stepId: string,
  ): Promise<Result<void>> {
    if (noteIds.length === 0) {
      return ok(undefined);
    }
    if (!isUuid(stepId) || !noteIds.every(isUuid)) {
      return err(appError('validation_failed', 'notes and step need UUIDs'));
    }
    try {
      await sql`
        UPDATE public.note
        SET anchor = jsonb_set(anchor, '{consumedByStepId}', to_jsonb(${stepId}::text))
        WHERE id = ANY(${sql.val([...noteIds])}::uuid[]) AND kind = 'instruction'
          AND anchor->>'consumedByStepId' IS NULL
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async saveManifest(
    tx: Tx,
    row: {
      readonly id: string;
      readonly runStepId: string;
      readonly manifestSha256: string;
      readonly manifest: ContextManifestV2;
    },
  ): Promise<Result<void>> {
    if (!isUuid(row.id) || !isUuid(row.runStepId)) {
      return err(appError('validation_failed', 'a manifest and its step need UUIDs'));
    }
    const items = encode(row.manifest.items, 'manifest items');
    if (!items.ok) {
      return items;
    }
    try {
      await sql`
        INSERT INTO public.context_manifest (
          id, step_id, items, total_tokens, budget_tokens, hash, policy_bundle_hash,
          brain_watermark
        )
        SELECT ${row.id}::uuid, s.id, ${items.value}, ${row.manifest.usedTokens},
               ${row.manifest.budgetTokens}, ${row.manifestSha256},
               s.artifacts->>'policyBundleHash', ${String(row.manifest.changesetWatermark)}
        FROM public.run_step s
        WHERE s.id = ${row.runStepId}::uuid
      `.execute(txOf(tx));
      const linked = await sql<{ id: string }>`
        UPDATE public.run_step SET context_manifest_id = ${row.id}::uuid
        WHERE id = ${row.runStepId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return linked.rows[0] === undefined
        ? err(appError('not_found', 'run step not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async pinWatermark(tx: Tx, runId: string, watermark: number): Promise<Result<number>> {
    if (!isUuid(runId)) {
      return err(appError('not_found', 'run not found'));
    }
    try {
      await sql`
        UPDATE public.run SET pinned_watermark = ${watermark}
        WHERE id = ${runId}::uuid AND pinned_watermark IS NULL
      `.execute(txOf(tx));
      const stored = await sql<{ pinned_watermark: string | null }>`
        SELECT pinned_watermark FROM public.run WHERE id = ${runId}::uuid
      `.execute(txOf(tx));
      const row = stored.rows[0];
      if (row === undefined || row.pinned_watermark === null) {
        return err(appError('not_found', 'run not found'));
      }
      return ok(Number(row.pinned_watermark));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Policy bundle hash and brain watermark of every step manifest of a run, in step order. */
  async parityFor(
    tx: Tx,
    runId: string,
  ): Promise<
    Result<
      readonly {
        readonly stepId: string;
        readonly policyBundleHash: string | null;
        readonly brainWatermark: string | null;
      }[]
    >
  > {
    if (!isUuid(runId)) {
      return ok([]);
    }
    try {
      const result = await sql<{
        step_id: string;
        policy_bundle_hash: string | null;
        brain_watermark: string | null;
      }>`
        SELECT m.step_id, m.policy_bundle_hash, m.brain_watermark
        FROM public.context_manifest m
        JOIN public.run_step s ON s.id = m.step_id
        WHERE s.run_id = ${runId}::uuid
        ORDER BY s.created_at, s.id
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          stepId: row.step_id,
          policyBundleHash: row.policy_bundle_hash,
          brainWatermark: row.brain_watermark,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  private async load(tx: Tx, where: JsonFragment): Promise<Result<readonly StoredRun[]>> {
    try {
      const runs = await sql<RunDbRow>`${RUN_SELECT} ${where} ORDER BY r.created_at, r.id`.execute(
        txOf(tx),
      );
      if (runs.rows.length === 0) {
        return ok([]);
      }
      const ids = runs.rows.map((row) => row.id);
      const steps = await sql<StepDbRow>`
        SELECT id, run_id, name, kind, status, blueprint_key, blueprint_version, blueprint_hash,
               harness, artifacts, created_at
        FROM public.run_step
        WHERE run_id = ANY(${sql.val(ids)}::uuid[])
        ORDER BY created_at, id
      `.execute(txOf(tx));
      const loaded: StoredRun[] = [];
      for (const row of runs.rows) {
        const run = runOf(
          row,
          steps.rows.filter((step) => step.run_id === row.id),
        );
        if (!run.ok) {
          return run;
        }
        loaded.push(run.value);
      }
      return ok(loaded);
    } catch (error) {
      return errOf(error);
    }
  }

  private async missingOrConflict(
    tx: Tx,
    table: 'public.run' | 'public.run_step' | 'public.gate',
    id: string,
    what: string,
  ): Promise<Result<void>> {
    const exists = await sql<{ id: string }>`
      SELECT id FROM ${sql.table(table)} WHERE id = ${id}::uuid
    `.execute(txOf(tx));
    return exists.rows[0] === undefined
      ? err(appError('not_found', `${what} not found`))
      : err(appError('conflict', `${what} changed concurrently`));
  }
}

function anchorIds(anchor: NoteAnchor): readonly string[] {
  switch (anchor.kind) {
    case 'work_item':
      return [anchor.workItemId];
    case 'run':
      return [anchor.runId];
    case 'step':
      return [anchor.runId, anchor.stepId];
    case 'file':
    case 'line':
      return [anchor.runId];
    default: {
      const unreachable: never = anchor;
      return unreachable;
    }
  }
}

type GateDbRow = {
  id: string;
  run_id: string;
  step_id: string | null;
  kind: Gate['kind'];
  status: Gate['status'];
  decided_by: string | null;
  decided_at: Date | string | null;
  comment: string | null;
  approval_id: string | null;
  created_at: Date | string;
};

function dateOf(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function gateOf(row: GateDbRow): Gate {
  return {
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id ?? '',
    kind: row.kind,
    status: row.status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at === null ? null : dateOf(row.decided_at),
    comment: row.comment,
    approvalId: row.approval_id,
    createdAt: dateOf(row.created_at),
  };
}

type NoteDbRow = {
  id: string;
  workspace_id: string;
  kind: RunNote['kind'];
  body: string;
  author: string;
  anchor: unknown;
  created_at: Date | string;
};

function noteOf(row: NoteDbRow): Result<RunNote> {
  const document = decodeStored(NoteDocumentSchema, row.anchor, 'note anchor');
  if (!document.ok) {
    return document;
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    text: row.body,
    anchor: document.value.anchor as unknown as NoteAnchor,
    author: row.author,
    createdAt: isoOf(row.created_at),
    consumedByStepId: document.value.consumedByStepId,
  });
}

type LockDbRow = { repo: string; branch: string; run_id: string; acquired_at: Date | string };

function lockOf(row: LockDbRow): BranchLock {
  return {
    repo: row.repo,
    branch: row.branch,
    runId: row.run_id,
    acquiredAt: dateOf(row.acquired_at),
  };
}

/** Implementation of {@link BranchLockRepository}; one unreleased lock per repository and branch. */
export class PgBranchLockRepository implements BranchLockRepository {
  async acquire(tx: Tx, lock: BranchLock): Promise<Result<void>> {
    if (!isUuid(lock.runId)) {
      return err(appError('validation_failed', 'a lock needs a run UUID'));
    }
    if (lock.repo.trim().length === 0 || lock.branch.trim().length === 0) {
      return err(appError('validation_failed', 'a lock needs a repository and a branch'));
    }
    try {
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.branch_lock (repo, branch, run_id, acquired_at)
        VALUES (${lock.repo}, ${lock.branch}, ${lock.runId}::uuid, ${lock.acquiredAt})
        ON CONFLICT (repo, branch) WHERE released_at IS NULL DO NOTHING
        RETURNING id
      `.execute(txOf(tx));
      if (inserted.rows[0] !== undefined) {
        return ok(undefined);
      }
      const held = await sql<{ run_id: string }>`
        SELECT run_id FROM public.branch_lock
        WHERE repo = ${lock.repo} AND branch = ${lock.branch} AND released_at IS NULL
      `.execute(txOf(tx));
      return held.rows[0]?.run_id === lock.runId
        ? ok(undefined)
        : err(appError('conflict', 'branch is locked by another run'));
    } catch (error) {
      return errOf(error);
    }
  }

  async release(tx: Tx, branch: string, runId: string): Promise<Result<void>> {
    if (!isUuid(runId)) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE public.branch_lock SET released_at = now(), updated_at = now()
        WHERE branch = ${branch} AND run_id = ${runId}::uuid AND released_at IS NULL
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async holder(tx: Tx, branch: string): Promise<Result<BranchLock | null>> {
    try {
      const result = await sql<LockDbRow>`
        SELECT repo, branch, run_id, acquired_at FROM public.branch_lock
        WHERE branch = ${branch} AND released_at IS NULL
        ORDER BY acquired_at, id
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : lockOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Locks a run still holds, for recovery after a crash. */
  async listHeld(tx: Tx, runId: string): Promise<Result<readonly BranchLock[]>> {
    if (!isUuid(runId)) {
      return ok([]);
    }
    try {
      const result = await sql<LockDbRow>`
        SELECT repo, branch, run_id, acquired_at FROM public.branch_lock
        WHERE run_id = ${runId}::uuid AND released_at IS NULL
        ORDER BY acquired_at, id
      `.execute(txOf(tx));
      return ok(result.rows.map(lockOf));
    } catch (error) {
      return errOf(error);
    }
  }
}
