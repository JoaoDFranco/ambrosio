// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL knowledge unit repository and unit state port. The repositories are stateless: the
 * database role belongs to the transaction the caller passes in. The review role reads revisions
 * and evidence directly (including content that is staged but not yet published) and is the only
 * role that writes `brain`. Every other role reads revisions and evidence through the visibility
 * functions and never sees staged, blocked or reverted content.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  EvidenceListOptions,
  NewRelation,
  StoredEvidence,
  StoredRevision,
  UnitIdentity,
  UnitRepository,
  UnitSearchQuery,
  UnitStatePort,
} from '@ambrosio/app-knowledge';
import type { Classification, KnowledgeUnit } from '@ambrosio/domain-knowledge';
import {
  appError,
  clampLimit,
  encodeCursor,
  err,
  ok,
  type AppError,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { KuRelationType } from '@ambrosio/schemas';
import { sql, type Insertable, type Transaction } from 'kysely';

import type {
  BrainKnowledgeUnitTable,
  BrainKuEvidenceTable,
  BrainKuRelationTable,
  BrainKuRevisionTable,
  Database,
} from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  CLASSIFICATION_ORDER,
  collect,
  evidenceFromRow,
  highestRevisionQuery,
  isHumanActor,
  isUuid,
  projectVisibleState,
  requireWorkspace,
  revisionFromRow,
  unitFromRow,
  visibleStates,
  type EvidenceRow,
  type RevisionRow,
  type UnitRow,
  type VisibleUnitState,
} from './knowledge-rows.js';
import {
  decodePageCursor,
  cursorText,
  errOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  type ConstraintRule,
} from './repository-support.js';

type Db = Transaction<Database>;

const LIFT_TIERS = ['T1', 'T2', 'T3'] as const;
const ORG_ROLES = ['position', 'taxonomy', 'routing-index', 'gateway', 'unit'] as const;

const REVISION_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'ku_revision_check',
    code: 'invariant_violated',
    message: 'a revision that is not human-authored needs a recorded human reviewer',
  },
];

/** The largest number of hops a relation expansion walks. */
export const MAX_RELATION_HOPS = 2 as const;

/** A unit reached by walking accepted relations from a seed, with its shortest hop distance. */
export type RelationHop = {
  readonly unitId: string;
  readonly hop: number;
  readonly relation: KuRelationType;
};

/** True when the transaction's role may read revisions and evidence directly. */
async function readsRevisionTables(db: Db): Promise<boolean> {
  const result = await sql<{ direct: boolean }>`
    SELECT has_table_privilege(current_user, 'brain.ku_revision', 'SELECT') AS direct
  `.execute(db);
  return result.rows[0]?.direct === true;
}

function forbiddenOutsideReview(what: string): Result<never> {
  return err(appError('forbidden', `${what} is available to the review role only`));
}

function projectAll(
  rows: readonly UnitRow[],
  states: ReadonlyMap<string, VisibleUnitState>,
): Result<readonly KnowledgeUnit[]> {
  return collect(rows, (row) => {
    const unit = unitFromRow(row);
    if (!unit.ok) {
      return unit;
    }
    const state = states.get(row.id);
    return ok(state === undefined ? unit.value : projectVisibleState(unit.value, state));
  });
}

const KEY_AT_REVISION = /^(.+)@r([1-9][0-9]*)$/;

/**
 * Kysely implementation of {@link UnitRepository}. Reads work on any runtime role; writes need the
 * review role, and the database refuses them on any other role with a `forbidden` failure.
 */
export class PgUnitRepository implements UnitRepository {
  async search(
    tx: Tx,
    workspaceId: string,
    query: UnitSearchQuery,
  ): Promise<Result<Page<KnowledgeUnit>, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    const position = decodePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let after: string | null = null;
    if (position.value !== null) {
      const key = cursorText(position.value, 'key');
      if (!key.ok) {
        return key;
      }
      after = key.value;
    }
    const limit = clampLimit(query.limit);
    const batchSize = query.status === undefined ? limit + 1 : Math.max(limit + 1, 100);
    const db = txOf(tx);
    const needle = query.q === undefined || query.q.length === 0 ? null : query.q.toLowerCase();
    const scope =
      query.scope === undefined || query.scope.length === 0 ? null : query.scope.toLowerCase();
    const collected: KnowledgeUnit[] = [];
    try {
      let exhausted = false;
      while (collected.length < limit + 1 && !exhausted) {
        let select = db
          .selectFrom('brain.knowledge_unit')
          .selectAll()
          .where('workspace_id', '=', workspaceId);
        if (query.flavour !== undefined) {
          select = select.where('flavour', '=', query.flavour);
        }
        if (needle !== null) {
          select = select.where(sql<boolean>`strpos(lower(key), ${needle}) > 0`);
        }
        if (scope !== null) {
          select = select.where(sql<boolean>`EXISTS (
            SELECT 1
            FROM jsonb_each(scope) AS entry (name, members)
            CROSS JOIN LATERAL jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(entry.members) = 'array' THEN entry.members ELSE '[]'::jsonb END
            ) AS member (value)
            WHERE lower(member.value) = ${scope}
          )`);
        }
        if (after !== null) {
          select = select.where(sql<boolean>`key COLLATE "C" > ${after}::text COLLATE "C"`);
        }
        const rows: UnitRow[] = await select
          .orderBy(sql`key COLLATE "C"`)
          .limit(batchSize)
          .execute();
        exhausted = rows.length < batchSize;
        const last = rows[rows.length - 1];
        if (last === undefined) {
          break;
        }
        after = last.key;
        const states = await visibleStates(
          db,
          rows.map((row) => row.id),
        );
        const projected = projectAll(rows, states);
        if (!projected.ok) {
          return projected;
        }
        for (const unit of projected.value) {
          if (query.status === undefined || unit.status === query.status) {
            collected.push(unit);
          }
        }
      }
    } catch (error) {
      return errOf(error);
    }
    const items = collected.slice(0, limit);
    const lastItem = items[items.length - 1];
    const nextCursor =
      collected.length > limit && lastItem !== undefined
        ? encodeCursor({ key: lastItem.key })
        : null;
    return ok({ items, nextCursor });
  }

  async getByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const db = txOf(tx);
      const row = await db
        .selectFrom('brain.knowledge_unit')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('key', '=', key)
        .executeTakeFirst();
      return await this.projectOne(db, row);
    } catch (error) {
      return errOf(error);
    }
  }

  async getById(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(unitId)) {
      return ok(null);
    }
    try {
      const db = txOf(tx);
      const row = await db
        .selectFrom('brain.knowledge_unit')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', unitId)
        .executeTakeFirst();
      return await this.projectOne(db, row);
    } catch (error) {
      return errOf(error);
    }
  }

  private async projectOne(
    db: Db,
    row: UnitRow | undefined,
  ): Promise<Result<KnowledgeUnit | null>> {
    if (row === undefined) {
      return ok(null);
    }
    const projected = projectAll([row], await visibleStates(db, [row.id]));
    if (!projected.ok) {
      return projected;
    }
    return ok(projected.value[0] ?? null);
  }

  /** Published revisions of the unit, oldest first; staged and blocked revisions never appear. */
  async listRevisions(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<readonly StoredRevision[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(unitId)) {
      return ok([]);
    }
    try {
      const result = await sql<RevisionRow>`
        SELECT r.*
        FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[${unitId}]::uuid[]) r
        JOIN brain.knowledge_unit u ON u.id = r.unit_id
        WHERE u.workspace_id = ${workspaceId}
        ORDER BY r.rev
      `.execute(txOf(tx));
      return collect(result.rows, revisionFromRow);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Reads one revision by id. The review role also sees staged revisions; other roles see published ones. */
  async getRevisionById(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
  ): Promise<Result<StoredRevision | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(revisionId)) {
      return ok(null);
    }
    try {
      const db = txOf(tx);
      const direct = await readsRevisionTables(db);
      const result = direct
        ? await sql<RevisionRow>`
            SELECT r.*
            FROM brain.ku_revision r
            JOIN brain.knowledge_unit u ON u.id = r.unit_id
            WHERE r.id = ${revisionId} AND u.workspace_id = ${workspaceId}
          `.execute(db)
        : await sql<RevisionRow>`
            SELECT r.*
            FROM brain.visible_revisions(brain.current_watermark()) r
            JOIN brain.knowledge_unit u ON u.id = r.unit_id
            WHERE r.id = ${revisionId} AND u.workspace_id = ${workspaceId}
          `.execute(db);
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return revisionFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Resolves a citation of the form `<unit key>@r<rev>` to that exact revision of the unit with
   * the key; a revision that is not visible to the transaction's role resolves to null.
   */
  async getRevisionByRef(
    tx: Tx,
    workspaceId: string,
    ref: string,
  ): Promise<Result<StoredRevision | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    const match = KEY_AT_REVISION.exec(ref);
    if (match === null) {
      return err(appError('validation_failed', 'a revision reference reads <key>@r<rev>'));
    }
    const key = match[1] ?? '';
    const rev = Number(match[2]);
    try {
      const db = txOf(tx);
      const unit = await db
        .selectFrom('brain.knowledge_unit')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('key', '=', key)
        .executeTakeFirst();
      if (unit === undefined) {
        return ok(null);
      }
      const direct = await readsRevisionTables(db);
      const result = direct
        ? await sql<RevisionRow>`
            SELECT r.* FROM brain.ku_revision r WHERE r.unit_id = ${unit.id} AND r.rev = ${rev}
          `.execute(db)
        : await sql<RevisionRow>`
            SELECT r.*
            FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[${unit.id}]::uuid[]) r
            WHERE r.rev = ${rev}
          `.execute(db);
      const row = result.rows[0];
      return row === undefined ? ok(null) : revisionFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async listEvidenceForRevision(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
    options: EvidenceListOptions = {},
  ): Promise<Result<readonly StoredEvidence[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(revisionId)) {
      return ok([]);
    }
    const includeWithdrawn = options.includeWithdrawn === true;
    try {
      const db = txOf(tx);
      const direct = await readsRevisionTables(db);
      if (!direct && includeWithdrawn) {
        return forbiddenOutsideReview('reading withdrawn evidence');
      }
      const result = direct
        ? await sql<EvidenceRow>`
            SELECT e.*
            FROM brain.ku_evidence e
            JOIN brain.ku_revision r ON r.id = e.revision_id
            JOIN brain.knowledge_unit u ON u.id = r.unit_id
            WHERE e.revision_id = ${revisionId}
              AND u.workspace_id = ${workspaceId}
              AND (${includeWithdrawn} OR e.withdrawn_at IS NULL)
            ORDER BY e.id
          `.execute(db)
        : await sql<EvidenceRow>`
            SELECT e.*
            FROM brain.visible_evidence(brain.current_watermark()) e
            JOIN brain.visible_revisions(brain.current_watermark()) r ON r.id = e.revision_id
            JOIN brain.knowledge_unit u ON u.id = r.unit_id
            WHERE e.revision_id = ${revisionId} AND u.workspace_id = ${workspaceId}
            ORDER BY e.id
          `.execute(db);
      return collect(result.rows, evidenceFromRow);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Highest revision number of the unit across every state, 0 when it has none; review role only. */
  async maxRev(tx: Tx, unitId: string): Promise<Result<number, AppError>> {
    if (!isUuid(unitId)) {
      return ok(0);
    }
    try {
      const db = txOf(tx);
      if (!(await readsRevisionTables(db))) {
        return forbiddenOutsideReview('reading the highest revision number');
      }
      const result = await highestRevisionQuery(unitId).execute(db);
      return ok(result.rows[0]?.highest ?? 0);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Walks accepted, published relations from the seeds for one or two hops inside the workspace,
   * skipping retired relations and relations that ended before `asOf`. A unit that a cycle leads
   * back to is not revisited; each reachable unit and relation kind is reported once with its
   * shortest hop distance.
   */
  async expandRelations(
    tx: Tx,
    workspaceId: string,
    seedIds: readonly string[],
    maxHops: number,
    asOf: Iso8601,
  ): Promise<Result<readonly RelationHop[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > MAX_RELATION_HOPS) {
      return err(
        appError('validation_failed', `maxHops must be between 1 and ${MAX_RELATION_HOPS}`),
      );
    }
    const seeds = seedIds.filter(isUuid);
    if (seeds.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<{ unit_id: string; hop: number; relation: KuRelationType }>`
        WITH RECURSIVE walk (unit_id, hop, path, relation) AS (
          SELECT r.to_unit, 1, ARRAY[r.from_unit, r.to_unit], r.relation
          FROM brain.visible_relation r
          JOIN brain.knowledge_unit fu ON fu.id = r.from_unit
          JOIN brain.knowledge_unit tu ON tu.id = r.to_unit
          WHERE r.from_unit = ANY (${seeds}::uuid[])
            AND r.status = 'accepted'
            AND fu.workspace_id = ${workspaceId}
            AND tu.workspace_id = ${workspaceId}
            AND (r.valid_to IS NULL OR r.valid_to > ${asOf}::timestamptz)
          UNION ALL
          SELECT r.to_unit, w.hop + 1, w.path || r.to_unit, r.relation
          FROM walk w
          JOIN brain.visible_relation r ON r.from_unit = w.unit_id
          JOIN brain.knowledge_unit tu ON tu.id = r.to_unit
          WHERE w.hop < ${maxHops}
            AND NOT r.to_unit = ANY (w.path)
            AND r.status = 'accepted'
            AND tu.workspace_id = ${workspaceId}
            AND (r.valid_to IS NULL OR r.valid_to > ${asOf}::timestamptz)
        )
        SELECT unit_id, min(hop)::int AS hop, relation
        FROM walk
        GROUP BY unit_id, relation
        ORDER BY min(hop), unit_id, relation
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({ unitId: row.unit_id, hop: row.hop, relation: row.relation })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async insertUnit(tx: Tx, unit: KnowledgeUnit, identity: UnitIdentity): Promise<void> {
    const scope = jsonbOf<BrainKnowledgeUnitTable['scope']>(unit.scope);
    if (!scope.ok) {
      throwFailure('validation_failed', 'unit scope is not canonical JSON');
    }
    const liftTier = identity.liftTier ?? 'T2';
    if (!LIFT_TIERS.some((tier) => tier === liftTier)) {
      throwFailure('validation_failed', 'unit lift tier is not supported');
    }
    const orgRole = identity.orgRole;
    if (orgRole !== null && !ORG_ROLES.some((role) => role === orgRole)) {
      throwFailure('validation_failed', 'unit organisation role is not supported');
    }
    let t3Meta: BrainKnowledgeUnitTable['t3_meta'] = null;
    if (identity.t3Meta !== null && identity.t3Meta !== undefined) {
      const encoded = jsonbOf<NonNullable<BrainKnowledgeUnitTable['t3_meta']>>(identity.t3Meta);
      if (!encoded.ok) {
        throwFailure('validation_failed', 'unit tier metadata is not canonical JSON');
      }
      t3Meta = encoded.value;
    }
    const row: Insertable<BrainKnowledgeUnitTable> = {
      id: unit.id,
      workspace_id: unit.workspaceId,
      key: unit.key,
      flavour: unit.flavour,
      status: unit.status,
      current_revision_id: unit.currentRevisionId,
      dok_level: unit.dok,
      confidence: unit.confidence,
      human_confirmed: unit.humanConfirmed,
      classification: unit.classification,
      effective_classification: unit.classification,
      half_life: unit.halfLife,
      scope: scope.value,
      valid_from: unit.validFrom,
      valid_to: unit.validTo,
      last_verified_at: unit.lastVerifiedAt,
      superseded_by: unit.supersededBy,
      created_at: unit.createdAt,
      updated_at: unit.updatedAt,
      brain_scope: identity.brainScope,
      lift_tier: liftTier as (typeof LIFT_TIERS)[number],
      t3_meta: t3Meta,
      locked: identity.locked,
      org_role: orgRole as (typeof ORG_ROLES)[number] | null,
    };
    try {
      await txOf(tx).insertInto('brain.knowledge_unit').values(row).execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async insertRevision(tx: Tx, revision: StoredRevision): Promise<void> {
    if (revision.reviewStatus !== 'accepted') {
      throwFailure('validation_failed', 'only accepted revisions are stored');
    }
    if (revision.runId !== null && !isUuid(revision.runId)) {
      throwFailure('validation_failed', 'the revision run id must be a UUID');
    }
    if (
      revision.origin !== 'human' &&
      (revision.reviewedBy === null ||
        revision.reviewedAt === null ||
        !isHumanActor(revision.reviewedBy))
    ) {
      throwFailure(
        'invariant_violated',
        'a revision that is not human-authored needs a recorded human reviewer',
      );
    }
    const body = jsonbOf<BrainKuRevisionTable['body']>(revision.body);
    if (!body.ok) {
      throwFailure('validation_failed', 'revision body is not canonical JSON');
    }
    const db = txOf(tx);
    try {
      const highest = await highestRevisionQuery(revision.unitId).execute(db);
      if (revision.rev <= (highest.rows[0]?.highest ?? 0)) {
        throwFailure('conflict', 'the unit already has a revision with this number or a later one');
      }
      const row: Insertable<BrainKuRevisionTable> = {
        id: revision.id,
        unit_id: revision.unitId,
        rev: revision.rev,
        schema_id: revision.schemaId,
        body: body.value,
        statement: revision.statement,
        human_statement: revision.humanStatement,
        machine_statement: revision.machineStatement,
        origin: revision.origin,
        actor: revision.actor,
        run_id: revision.runId,
        change_kind: revision.changeKind,
        change_reason: revision.changeReason,
        parent_rev_id: revision.parentRevId,
        review_status: 'accepted',
        reviewed_by: revision.reviewedBy,
        reviewed_at: revision.reviewedAt,
        created_at: revision.createdAt,
        changeset_id: revision.changesetId,
        restores_changeset_id: revision.restoresChangesetId,
        unit_status: revision.unitStatus,
        superseded_by: revision.supersededBy,
        human_confirmed: revision.humanConfirmed,
        valid_from: revision.validFrom,
        valid_to: revision.validTo,
        valid_from_precision: revision.validFromPrecision,
        valid_to_precision: revision.validToPrecision,
      };
      await db.insertInto('brain.ku_revision').values(row).execute();
    } catch (error) {
      throwMapped(error, REVISION_RULES);
    }
  }

  /**
   * Writes the columns every writer role may change on a unit row: confidence and the update
   * time. Identity, lifecycle and classification columns change only through the revision and
   * the unit state port.
   */
  async updateUnit(tx: Tx, unit: KnowledgeUnit): Promise<void> {
    try {
      const result = await txOf(tx)
        .updateTable('brain.knowledge_unit')
        .set({ confidence: unit.confidence, updated_at: unit.updatedAt })
        .where('id', '=', unit.id)
        .where('workspace_id', '=', unit.workspaceId)
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n) {
        throwFailure('not_found', 'unit not found');
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  async insertEvidence(tx: Tx, evidence: StoredEvidence): Promise<void> {
    const locator = jsonbOf<BrainKuEvidenceTable['locator']>(evidence.locator);
    if (!locator.ok) {
      throwFailure('validation_failed', 'evidence locator is not canonical JSON');
    }
    const row: Insertable<BrainKuEvidenceTable> = {
      id: evidence.id,
      revision_id: evidence.revisionId,
      source_id: evidence.sourceId.length === 0 ? null : evidence.sourceId,
      source_key: evidence.sourceKey,
      locator: locator.value,
      quote: evidence.quote,
      stance: evidence.stance,
      support_label: evidence.supportLabel,
      withdrawn_at: evidence.withdrawnAt,
    };
    try {
      await txOf(tx).insertInto('brain.ku_evidence').values(row).execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async insertRelation(tx: Tx, relation: NewRelation): Promise<void> {
    const row: Insertable<BrainKuRelationTable> = {
      from_unit: relation.fromUnitId,
      to_unit: relation.toUnitId,
      relation: relation.relation,
      origin: relation.origin,
      status: 'accepted',
      changeset_id: relation.changesetId,
      valid_from: relation.validFrom,
      valid_to: relation.validTo,
    };
    try {
      await txOf(tx).insertInto('brain.ku_relation').values(row).execute();
    } catch (error) {
      throwMapped(error);
    }
  }
}

function ascendingUnique(unitIds: readonly string[]): string[] {
  return [...new Set(unitIds)].filter(isUuid).sort();
}

/**
 * Kysely implementation of {@link UnitStatePort} for the review role: any other role is refused
 * by the database with a `forbidden` failure.
 */
export class PgUnitStatePort implements UnitStatePort {
  async lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    const ids = ascendingUnique(unitIds);
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        SELECT id FROM brain.knowledge_unit WHERE id = ANY (${ids}::uuid[]) ORDER BY id FOR UPDATE
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Returns a disputed unit to `verified` (human confirmed) or `supported` once no live
   * contradicting evidence remains on its visible revision.
   */
  async clearDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    const ids = ascendingUnique(unitIds);
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE brain.knowledge_unit u
        SET confidence = CASE
              WHEN coalesce(
                (SELECT v.human_confirmed
                 FROM brain.visible_units_of(brain.current_watermark(), ARRAY[u.id]) v),
                u.human_confirmed
              ) THEN 'verified'
              ELSE 'supported'
            END,
            updated_at = now()
        WHERE u.id = ANY (${ids}::uuid[])
          AND u.confidence = 'disputed'
          AND NOT EXISTS (
            SELECT 1
            FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[u.id]) r
            JOIN brain.ku_evidence e ON e.revision_id = r.id
            WHERE e.stance = 'contradicts' AND e.withdrawn_at IS NULL
          )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async markDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    return this.setConfidence(tx, unitIds, 'disputed');
  }

  async markStale(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    return this.setConfidence(tx, unitIds, 'stale');
  }

  /** Recomputes the effective classification in the database and reports what it computed. */
  async tighten(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<
    Result<readonly { readonly unitId: string; readonly effectiveClassification: Classification }[]>
  > {
    const ids = ascendingUnique(unitIds);
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      await sql`SELECT brain.sync_unit_state(${ids}::uuid[])`.execute(db);
      const rows = await db
        .selectFrom('brain.knowledge_unit')
        .select(['id', 'effective_classification'])
        .where('id', 'in', ids)
        .orderBy('id')
        .execute();
      const known = new Set<string>(CLASSIFICATION_ORDER);
      const tightened: { unitId: string; effectiveClassification: Classification }[] = [];
      for (const row of rows) {
        if (!known.has(row.effective_classification)) {
          return err(appError('schema_mismatch', 'stored effective classification is unknown'));
        }
        tightened.push({ unitId: row.id, effectiveClassification: row.effective_classification });
      }
      return ok(tightened);
    } catch (error) {
      return errOf(error);
    }
  }

  private async setConfidence(
    tx: Tx,
    unitIds: readonly string[],
    confidence: 'disputed' | 'stale',
  ): Promise<Result<void>> {
    const ids = ascendingUnique(unitIds);
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE brain.knowledge_unit
        SET confidence = ${confidence}, updated_at = now()
        WHERE id = ANY (${ids}::uuid[])
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
