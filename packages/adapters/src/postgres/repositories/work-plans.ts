// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories for orchestration plans and agent requests. They run on the app pool
 * inside the caller's transaction.
 *
 * A stored plan keeps its whole document, including its version counter, in `plan_json`; the
 * status, hash, approval token and timestamps also live in their own columns, and the columns win
 * when a row is read. Plan updates compare the version inside the document, so a stale writer
 * updates nothing and receives `conflict`.
 *
 * A plan becomes approved only against the current dossier: the intake run must not be stale,
 * must still hold the dossier hash the plan was built from, and must have no open blocking
 * question. The intake run row is locked first, then any previously approved plan of the work
 * item is superseded, then the plan itself is approved. A plan whose run has already started is
 * never marked stale.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  AgentRequestRepository,
  AgentRequestRow,
  PlanRepository,
  StoredPlan,
} from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

type PlanStatus = StoredPlan['status'];

const PlanDocumentSchema = Type.Object(
  { planId: Type.String(), version: Type.Number() },
  { additionalProperties: true },
);

const RequestNoteSchema = Type.Object({
  workspaceId: Type.String(),
  projectId: Type.String(),
  requestedBy: Type.String(),
  waiverReason: Type.Union([Type.String(), Type.Null()]),
});

type PlanDbRow = {
  id: string;
  workspace_id: string;
  work_item_id: string;
  intake_run_id: string;
  plan_json: unknown;
  plan_hash: string;
  previous_plan_id: string | null;
  status: PlanStatus;
  approved_by_token: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const PLAN_SELECT = sql`
  SELECT p.id, w.workspace_id, p.work_item_id, p.intake_run_id, p.plan_json, p.plan_hash,
         p.previous_plan_id, p.status, p.approved_by_token, p.created_at, p.updated_at
  FROM public.orchestration_plan p
  JOIN public.work_item w ON w.id = p.work_item_id
`;

function planOf(row: PlanDbRow): Result<StoredPlan> {
  const document = decodeStored(PlanDocumentSchema, row.plan_json, 'orchestration plan');
  if (!document.ok) {
    return document;
  }
  const stored = row.plan_json as Omit<StoredPlan, 'status'>;
  return ok({
    ...stored,
    planId: row.id,
    workspaceId: row.workspace_id,
    workItemId: row.work_item_id,
    intakeRunId: row.intake_run_id,
    planHash: row.plan_hash,
    previousPlanId: row.previous_plan_id,
    status: row.status,
    approvedByToken: row.approved_by_token,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

function plansOf(rows: readonly PlanDbRow[]): Result<readonly StoredPlan[]> {
  const plans: StoredPlan[] = [];
  for (const row of rows) {
    const plan = planOf(row);
    if (!plan.ok) {
      return plan;
    }
    plans.push(plan.value);
  }
  return ok(plans);
}

function checkPlanIds(plan: StoredPlan): Result<void> {
  const ids = [plan.planId, plan.workItemId, plan.intakeRunId];
  if (!ids.every(isUuid)) {
    return err(
      appError('validation_failed', 'a plan, its work item and its intake run need UUIDs'),
    );
  }
  if (plan.previousPlanId !== null && !isUuid(plan.previousPlanId)) {
    return err(appError('validation_failed', 'a previous plan id must be a UUID'));
  }
  return ok(undefined);
}

export type PlanApproval = {
  readonly token: string;
  readonly planHash: string;
  readonly currentDossierHash: string;
};

/** Implementation of {@link PlanRepository}; wire it with the app pool. */
export class PgPlanRepository implements PlanRepository {
  async insert(tx: Tx, plan: StoredPlan): Promise<Result<void>> {
    const ids = checkPlanIds(plan);
    if (!ids.ok) {
      return ids;
    }
    const document = jsonbOf<ReturnType<typeof sql>>(plan);
    if (!document.ok) {
      return document;
    }
    try {
      await sql`
        INSERT INTO public.orchestration_plan (
          id, work_item_id, intake_run_id, dossier_hash, plan_json, plan_hash, previous_plan_id,
          status, approved_by_token, approved_at, created_at, updated_at
        ) VALUES (
          ${plan.planId}::uuid, ${plan.workItemId}::uuid, ${plan.intakeRunId}::uuid,
          ${plan.intake.dossierHash}, ${document.value}, ${plan.planHash},
          ${plan.previousPlanId}::uuid, ${plan.status}, ${plan.approvedByToken}::uuid,
          ${plan.status === 'approved' ? plan.updatedAt : null}::timestamptz,
          ${plan.createdAt}::timestamptz, ${plan.updatedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<StoredPlan | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<PlanDbRow>`${PLAN_SELECT} WHERE p.id = ${id}::uuid`.execute(
        txOf(tx),
      );
      const row = result.rows[0];
      return row === undefined ? ok(null) : planOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<StoredPlan | null>> {
    if (!isUuid(workItemId)) {
      return ok(null);
    }
    try {
      const result = await sql<PlanDbRow>`
        ${PLAN_SELECT}
        WHERE p.work_item_id = ${workItemId}::uuid
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : planOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async listForWorkItem(tx: Tx, workItemId: string): Promise<Result<readonly StoredPlan[]>> {
    if (!isUuid(workItemId)) {
      return ok([]);
    }
    try {
      const result = await sql<PlanDbRow>`
        ${PLAN_SELECT}
        WHERE p.work_item_id = ${workItemId}::uuid
        ORDER BY p.created_at, p.id
      `.execute(txOf(tx));
      return plansOf(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async listOpenForIntake(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredPlan[]>> {
    if (!isUuid(intakeRunId)) {
      return ok([]);
    }
    try {
      const result = await sql<PlanDbRow>`
        ${PLAN_SELECT}
        WHERE p.intake_run_id = ${intakeRunId}::uuid AND p.status IN ('proposed', 'approved')
        ORDER BY p.created_at, p.id
      `.execute(txOf(tx));
      return plansOf(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: Tx, plan: StoredPlan, expectedVersion: number): Promise<Result<void>> {
    const ids = checkPlanIds(plan);
    if (!ids.ok) {
      return ids;
    }
    const document = jsonbOf<ReturnType<typeof sql>>(plan);
    if (!document.ok) {
      return document;
    }
    try {
      const current = await sql<{ status: PlanStatus; version: number }>`
        SELECT status, (plan_json->>'version')::int AS version
        FROM public.orchestration_plan
        WHERE id = ${plan.planId}::uuid
        FOR UPDATE
      `.execute(txOf(tx));
      const row = current.rows[0];
      if (row === undefined) {
        return err(appError('not_found', 'plan not found'));
      }
      if (row.version !== expectedVersion) {
        return err(appError('conflict', 'plan changed concurrently'));
      }
      if (plan.status === 'approved' && row.status !== 'approved') {
        const guarded = await guardApproval(tx, plan.planId, plan.workItemId, plan.intakeRunId, {
          planHash: plan.planHash,
          dossierHash: plan.intake.dossierHash,
        });
        if (!guarded.ok) {
          return guarded;
        }
      }
      await sql`
        UPDATE public.orchestration_plan
        SET plan_json = ${document.value}, plan_hash = ${plan.planHash}, status = ${plan.status},
            approved_by_token = ${plan.approvedByToken}::uuid,
            approved_at = CASE
              WHEN ${plan.status} = 'approved' THEN coalesce(approved_at, ${plan.updatedAt}::timestamptz)
              ELSE approved_at
            END,
            updated_at = ${plan.updatedAt}::timestamptz
        WHERE id = ${plan.planId}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Approves a proposed plan in the caller's transaction. The intake run is locked and checked
   * first, the open blocking questions next; a previously approved plan of the same work item
   * becomes superseded before this one is approved.
   */
  async approve(tx: Tx, id: string, approval: PlanApproval): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'plan not found'));
    }
    try {
      const found = await sql<{ work_item_id: string; intake_run_id: string }>`
        SELECT work_item_id, intake_run_id FROM public.orchestration_plan
        WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const plan = found.rows[0];
      if (plan === undefined) {
        return err(appError('not_found', 'plan not found'));
      }
      const guarded = await guardApproval(tx, id, plan.work_item_id, plan.intake_run_id, {
        planHash: approval.planHash,
        dossierHash: approval.currentDossierHash,
      });
      if (!guarded.ok) {
        return guarded;
      }
      const approved = await sql<{ id: string }>`
        UPDATE public.orchestration_plan
        SET status = 'approved', approved_by_token = ${approval.token}::uuid, approved_at = now(),
            updated_at = now(),
            plan_json = jsonb_set(
              jsonb_set(plan_json, '{status}', '"approved"'),
              '{version}', to_jsonb(coalesce((plan_json->>'version')::int, 0) + 1)
            )
        WHERE id = ${id}::uuid AND status = 'proposed' AND plan_hash = ${approval.planHash}
          AND dossier_hash = ${approval.currentDossierHash}
        RETURNING id
      `.execute(txOf(tx));
      return approved.rows[0] === undefined
        ? err(appError('conflict', 'plan is not proposed or its hash changed'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Marks proposed plans, and approved plans that no run has started from, as stale for one
   * intake run, and returns the ids that changed. An approved plan with a live run is left as
   * it is.
   */
  async markStaleForIntake(tx: Tx, intakeRunId: string): Promise<Result<readonly string[]>> {
    if (!isUuid(intakeRunId)) {
      return ok([]);
    }
    try {
      const changed = await sql<{ id: string }>`
        UPDATE public.orchestration_plan p
        SET status = 'stale', updated_at = now(),
            plan_json = jsonb_set(
              jsonb_set(p.plan_json, '{status}', '"stale"'),
              '{version}', to_jsonb(coalesce((p.plan_json->>'version')::int, 0) + 1)
            )
        WHERE p.intake_run_id = ${intakeRunId}::uuid
          AND (
            p.status = 'proposed'
            OR (
              p.status = 'approved'
              AND coalesce(p.plan_json->>'startedAt', '') = ''
              AND NOT EXISTS (
                SELECT 1 FROM public.run r
                WHERE r.plan_id = p.id AND r.status IN ('queued', 'running', 'waiting_gate')
              )
            )
          )
        RETURNING p.id
      `.execute(txOf(tx));
      return ok(changed.rows.map((row) => row.id));
    } catch (error) {
      return errOf(error);
    }
  }
}

async function guardApproval(
  tx: Tx,
  planId: string,
  workItemId: string,
  intakeRunId: string,
  expected: { readonly planHash: string; readonly dossierHash: string },
): Promise<Result<void>> {
  const stored = await sql<{ status: PlanStatus; plan_hash: string; dossier_hash: string }>`
    SELECT status, plan_hash, dossier_hash FROM public.orchestration_plan
    WHERE id = ${planId}::uuid
    FOR UPDATE
  `.execute(txOf(tx));
  const plan = stored.rows[0];
  if (plan === undefined) {
    return err(appError('not_found', 'plan not found'));
  }
  if (plan.status !== 'proposed' || plan.plan_hash !== expected.planHash) {
    return err(appError('conflict', 'plan is not proposed or its hash changed'));
  }
  if (plan.dossier_hash !== expected.dossierHash) {
    return err(appError('stale', 'the plan was built from a dossier that is no longer current'));
  }
  const run = await sql<{ status: string; dossier_hash: string | null }>`
    SELECT status, dossier_hash FROM public.intake_run
    WHERE id = ${intakeRunId}::uuid
    FOR UPDATE
  `.execute(txOf(tx));
  const intake = run.rows[0];
  if (intake === undefined) {
    return err(appError('not_found', 'intake run not found'));
  }
  if (intake.status !== 'confirmed' || intake.dossier_hash !== expected.dossierHash) {
    return err(appError('stale', 'the plan was built from a dossier that is no longer current'));
  }
  const blocking = await sql<{ open: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM public.intake_question
      WHERE intake_run_id = ${intakeRunId}::uuid AND blocking AND status IN ('open', 'sent')
    ) AS open
  `.execute(txOf(tx));
  if (blocking.rows[0]?.open === true) {
    return err(appError('precondition_failed', 'a blocking question is still open'));
  }
  await sql`
    UPDATE public.orchestration_plan
    SET status = 'superseded', updated_at = now(),
        plan_json = jsonb_set(
          jsonb_set(plan_json, '{status}', '"superseded"'),
          '{version}', to_jsonb(coalesce((plan_json->>'version')::int, 0) + 1)
        )
    WHERE work_item_id = ${workItemId}::uuid AND status = 'approved' AND id <> ${planId}::uuid
  `.execute(txOf(tx));
  return ok(undefined);
}

type RequestDbRow = {
  id: string;
  scope_ref: string;
  agent_key: string;
  mode: AgentRequestRow['mode'];
  reason: string | null;
  waived_in_plan: string | null;
  created_at: Date | string;
  workspace_id: string | null;
};

function requestNoteOf(reason: string | null): Result<typeof RequestNoteSchema.static | null> {
  if (reason === null) {
    return ok(null);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reason);
  } catch {
    return err(appError('schema_mismatch', 'stored agent request note is not valid'));
  }
  return decodeStored(RequestNoteSchema, parsed, 'agent request note');
}

function requestOf(row: RequestDbRow): Result<AgentRequestRow> {
  const note = requestNoteOf(row.reason);
  if (!note.ok) {
    return note;
  }
  if (note.value === null) {
    return err(appError('schema_mismatch', 'stored agent request has no note'));
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id ?? note.value.workspaceId,
    workItemId: row.scope_ref,
    projectId: note.value.projectId,
    requestedBy: note.value.requestedBy,
    agentKey: row.agent_key,
    mode: row.mode,
    createdAt: isoOf(row.created_at),
    waivedByPlanId: row.waived_in_plan,
    waiverReason: note.value.waiverReason,
  });
}

/**
 * Implementation of {@link AgentRequestRepository}. A request is scoped to its work item; the
 * requesting project, the requester and any waiver reason travel as a JSON note in the `reason`
 * column. Inserting the same agent for the same work item again replaces its mode and note.
 */
export class PgAgentRequestRepository implements AgentRequestRepository {
  async insert(tx: Tx, row: AgentRequestRow): Promise<Result<void>> {
    if (!isUuid(row.id) || !isUuid(row.workItemId)) {
      return err(appError('validation_failed', 'a request and its work item need UUIDs'));
    }
    if (row.waivedByPlanId !== null && !isUuid(row.waivedByPlanId)) {
      return err(appError('validation_failed', 'a waiving plan id must be a UUID'));
    }
    try {
      const existing = await sql<{
        mode: AgentRequestRow['mode'];
        reason: string | null;
        waived_in_plan: string | null;
      }>`
        SELECT mode, reason, waived_in_plan FROM public.agent_request
        WHERE scope_kind = 'work_item' AND scope_ref = ${row.workItemId}
          AND agent_key = ${row.agentKey}
        FOR UPDATE
      `.execute(txOf(tx));
      const current = existing.rows[0];
      let waivedInPlan = row.waivedByPlanId;
      let waiverReason = row.waiverReason;
      if (current !== undefined) {
        const stored = requestNoteOf(current.reason);
        if (!stored.ok) {
          return stored;
        }
        if (stored.value !== null && stored.value.projectId !== row.projectId) {
          return err(
            appError('conflict', 'another project already requested this agent for the work item'),
          );
        }
        if (current.mode === row.mode && row.waivedByPlanId === null) {
          waivedInPlan = current.waived_in_plan;
          waiverReason = stored.value?.waiverReason ?? null;
        }
      }
      const note = JSON.stringify({
        workspaceId: row.workspaceId,
        projectId: row.projectId,
        requestedBy: row.requestedBy,
        waiverReason,
      });
      await sql`
        INSERT INTO public.agent_request (
          id, scope_kind, scope_ref, agent_key, mode, reason, waived_in_plan, created_at
        ) VALUES (
          ${row.id}::uuid, 'work_item', ${row.workItemId}, ${row.agentKey}, ${row.mode}, ${note},
          ${waivedInPlan}::uuid, ${row.createdAt}::timestamptz
        )
        ON CONFLICT (scope_kind, scope_ref, agent_key) DO UPDATE
        SET mode = EXCLUDED.mode, reason = EXCLUDED.reason,
            waived_in_plan = EXCLUDED.waived_in_plan, updated_at = now()
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async forWorkItem(
    tx: Tx,
    workItemId: string,
    projectId: string,
  ): Promise<Result<readonly AgentRequestRow[]>> {
    if (!isUuid(workItemId)) {
      return ok([]);
    }
    try {
      const result = await sql<RequestDbRow>`
        SELECT a.id, a.scope_ref, a.agent_key, a.mode, a.reason, a.waived_in_plan, a.created_at,
               w.workspace_id
        FROM public.agent_request a
        JOIN public.work_item w ON w.id::text = a.scope_ref
        WHERE a.scope_kind = 'work_item' AND a.scope_ref = ${workItemId}
        ORDER BY a.created_at, a.id
      `.execute(txOf(tx));
      const rows: AgentRequestRow[] = [];
      for (const row of result.rows) {
        const mapped = requestOf(row);
        if (!mapped.ok) {
          return mapped;
        }
        if (mapped.value.projectId === projectId) {
          rows.push(mapped.value);
        }
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async recordWaiver(tx: Tx, id: string, planId: string, reason: string): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'agent request not found'));
    }
    if (!isUuid(planId)) {
      return err(appError('validation_failed', 'a waiving plan id must be a UUID'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.agent_request
        SET waived_in_plan = ${planId}::uuid,
            reason = (coalesce(reason, '{}')::jsonb || ${JSON.stringify({ waiverReason: reason })}::jsonb)::text,
            updated_at = now()
        WHERE id = ${id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'agent request not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
