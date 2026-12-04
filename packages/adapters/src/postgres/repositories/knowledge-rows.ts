// SPDX-License-Identifier: Apache-2.0
/**
 * Row mappers shared by the knowledge repositories: stored units, revisions and evidence rows to
 * their domain shapes, plus the argument checks every read method applies first.
 */

import type { RevisionState, StoredEvidence, StoredRevision } from '@ambrosio/app-knowledge';
import type { KnowledgeUnit } from '@ambrosio/domain-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { KnowledgeUnitScope, type Classification } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql, type RawBuilder, type Selectable, type Transaction } from 'kysely';

import type {
  BrainKnowledgeUnitTable,
  BrainKuEvidenceTable,
  BrainKuRevisionTable,
  Database,
} from '../db-types.js';
import { decodeStored, isoOf } from './repository-support.js';

export type UnitRow = Selectable<BrainKnowledgeUnitTable>;
export type RevisionRow = Selectable<BrainKuRevisionTable>;
export type EvidenceRow = Selectable<BrainKuEvidenceTable>;

/** Classification names from least to most restrictive. */
export const CLASSIFICATION_ORDER: readonly Classification[] = [
  'public',
  'internal',
  'confidential',
  'restricted',
];

const MACHINE_ACTOR_PREFIXES = ['run:', 'job:'] as const;

/** A human actor id is non-empty, carries no namespace colon and is not a run or job id. */
export function isHumanActor(actor: string): boolean {
  const trimmed = actor.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (MACHINE_ACTOR_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  return !trimmed.includes(':');
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** An empty or malformed workspace id is rejected before any SQL runs. */
export function requireWorkspace(workspaceId: string): Result<void> {
  if (workspaceId.trim().length === 0) {
    return err(appError('validation_failed', 'workspaceId is required'));
  }
  if (!isUuid(workspaceId)) {
    return err(appError('validation_failed', 'workspaceId must be a UUID'));
  }
  return ok(undefined);
}

const EvidenceLocatorSchema = Type.Union([
  Type.Object({ section: Type.String() }, { additionalProperties: false }),
  Type.Object({ page: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  Type.Object(
    {
      path: Type.String(),
      commit: Type.String(),
      startLine: Type.Integer({ minimum: 1 }),
      endLine: Type.Integer({ minimum: 1 }),
    },
    { additionalProperties: false },
  ),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The unit as stored; callers project the visible revision state onto it when they need it. */
export function unitFromRow(row: UnitRow): Result<KnowledgeUnit> {
  const scope = decodeStored(KnowledgeUnitScope, row.scope, 'unit scope');
  if (!scope.ok) {
    return scope;
  }
  const dok = row.dok_level;
  if (dok !== null && dok !== 1 && dok !== 2 && dok !== 3 && dok !== 4) {
    return err(appError('schema_mismatch', 'stored unit has an unsupported depth of knowledge'));
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    key: row.key,
    flavour: row.flavour,
    status: row.status,
    currentRevisionId: row.current_revision_id,
    dok,
    confidence: row.confidence,
    humanConfirmed: row.human_confirmed,
    classification: row.classification,
    halfLife: row.half_life,
    scope: scope.value,
    validFrom: row.valid_from === null ? null : isoOf(row.valid_from),
    validTo: row.valid_to === null ? null : isoOf(row.valid_to),
    lastVerifiedAt: row.last_verified_at === null ? null : isoOf(row.last_verified_at),
    supersededBy: row.superseded_by,
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

/** The state a published revision establishes for its unit. */
export type VisibleUnitState = {
  readonly unit_id: string;
  readonly revision_id: string;
  readonly rev: number;
  readonly unit_status: 'accepted' | 'deprecated' | 'superseded';
  readonly superseded_by: string | null;
  readonly human_confirmed: boolean;
  readonly valid_from: Date | null;
  readonly valid_to: Date | null;
};

/**
 * The state each listed unit has at the given watermark (the current one when omitted); units with
 * no published revision at that watermark are absent.
 */
export async function visibleStates(
  db: Transaction<Database>,
  unitIds: readonly string[],
  watermark?: number,
): Promise<ReadonlyMap<string, VisibleUnitState>> {
  if (unitIds.length === 0) {
    return new Map();
  }
  const ids = [...unitIds];
  const pinned =
    watermark === undefined ? sql`brain.current_watermark()` : sql`${watermark}::bigint`;
  const result = await sql<VisibleUnitState>`
    SELECT unit_id, revision_id, rev, unit_status, superseded_by, human_confirmed, valid_from, valid_to
    FROM brain.visible_units_of(${pinned}, ${ids}::uuid[])
  `.execute(db);
  return new Map(result.rows.map((row) => [row.unit_id, row]));
}

/** The classification ceilings the candidate readers accept; a restricted ceiling serves up to confidential. */
export type ServedCeiling = 'public' | 'internal' | 'confidential';

export function servedCeilingOf(ceiling: Classification): ServedCeiling {
  return ceiling === 'restricted' ? 'confidential' : ceiling;
}

/** Every classification a unit may carry and still be served under the ceiling. */
export function classificationsUpTo(ceiling: ServedCeiling): readonly Classification[] {
  return CLASSIFICATION_ORDER.slice(0, CLASSIFICATION_ORDER.indexOf(ceiling) + 1);
}

/**
 * The revision each listed unit currently serves at the watermark under the ceiling. A unit whose
 * newest visible revision does not clear the ceiling is absent; an older revision never stands in
 * for it.
 */
export async function servedRevisions(
  db: Transaction<Database>,
  input: {
    readonly watermark: number;
    readonly ceiling: ServedCeiling;
    readonly unitIds: readonly string[];
    readonly states: ReadonlyMap<string, VisibleUnitState>;
  },
): Promise<ReadonlyMap<string, RevisionRow>> {
  const ids = input.unitIds.filter((id) => input.states.has(id));
  if (ids.length === 0) {
    return new Map();
  }
  const result = await sql<RevisionRow>`
    SELECT *
    FROM brain.read_visible_revisions(${input.watermark}::bigint, ${ids}::uuid[], ${input.ceiling})
  `.execute(db);
  const served = new Map<string, RevisionRow>();
  for (const row of result.rows) {
    if (input.states.get(row.unit_id)?.revision_id === row.id) {
      served.set(row.unit_id, row);
    }
  }
  return served;
}

/** Highest revision number of a unit in any state, 0 when it has none; read through the `(unit_id, rev)` index. */
export function highestRevisionQuery(unitId: string): RawBuilder<{ highest: number }> {
  return sql<{ highest: number }>`
    SELECT coalesce(max(rev), 0)::int AS highest
    FROM brain.ku_revision
    WHERE unit_id = ${unitId}::uuid
  `;
}

/**
 * Whether the unit has a revision that belongs to a staged changeset. The unit's own revisions are
 * read first, through the `(unit_id, rev)` index, so the cost does not depend on how many
 * changesets are staged.
 */
export function stagedRevisionQuery(unitId: string): RawBuilder<{ staged: boolean }> {
  return sql<{ staged: boolean }>`
    SELECT EXISTS (
      WITH unit_changesets AS MATERIALIZED (
        SELECT r.changeset_id
        FROM brain.ku_revision r
        WHERE r.unit_id = ${unitId}::uuid
      )
      SELECT 1
      FROM unit_changesets u
      JOIN brain.changeset c ON c.id = u.changeset_id
      WHERE c.status = 'staged'
    ) AS staged
  `;
}

/** Status, current revision, supersession and validity follow the visible revision. */
export function projectVisibleState(unit: KnowledgeUnit, state: VisibleUnitState): KnowledgeUnit {
  return {
    ...unit,
    status: state.unit_status,
    currentRevisionId: state.revision_id,
    supersededBy: state.superseded_by,
    humanConfirmed: state.human_confirmed,
    validFrom: state.valid_from === null ? null : isoOf(state.valid_from),
    validTo: state.valid_to === null ? null : isoOf(state.valid_to),
  };
}

export function revisionFromRow(row: RevisionRow): Result<StoredRevision> {
  if (!isRecord(row.body)) {
    return err(appError('schema_mismatch', 'stored revision body is not an object'));
  }
  const state: RevisionState = {
    changesetId: row.changeset_id,
    restoresChangesetId: row.restores_changeset_id,
    unitStatus: row.unit_status,
    supersededBy: row.superseded_by,
    humanConfirmed: row.human_confirmed,
    validFrom: row.valid_from === null ? null : isoOf(row.valid_from),
    validTo: row.valid_to === null ? null : isoOf(row.valid_to),
    validFromPrecision: row.valid_from_precision,
    validToPrecision: row.valid_to_precision,
  };
  return ok({
    id: row.id,
    unitId: row.unit_id,
    rev: row.rev,
    schemaId: row.schema_id,
    body: row.body,
    statement: row.statement,
    humanStatement: row.human_statement,
    machineStatement: row.machine_statement,
    origin: row.origin,
    actor: row.actor,
    runId: row.run_id,
    blueprintVersion: null,
    model: null,
    changeKind: row.change_kind,
    changeReason: row.change_reason ?? '',
    parentRevId: row.parent_rev_id,
    reviewStatus: row.review_status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at === null ? null : isoOf(row.reviewed_at),
    createdAt: isoOf(row.created_at),
    ...state,
  });
}

/** A purged source leaves no id behind, so its evidence maps to an empty source id. */
export function evidenceFromRow(row: EvidenceRow): Result<StoredEvidence> {
  const locator = decodeStored(EvidenceLocatorSchema, row.locator, 'evidence locator');
  if (!locator.ok) {
    return locator;
  }
  return ok({
    id: row.id,
    revisionId: row.revision_id,
    sourceId: row.source_id ?? '',
    locator: locator.value,
    quote: row.quote,
    stance: row.stance,
    sourceKey: row.source_key,
    supportLabel: row.support_label,
    withdrawnAt: row.withdrawn_at === null ? null : isoOf(row.withdrawn_at),
  });
}

/** Collects the first failure of a mapped list, or the mapped values. */
export function collect<Row, Item>(
  rows: readonly Row[],
  map: (row: Row) => Result<Item>,
): Result<readonly Item[]> {
  const items: Item[] = [];
  for (const row of rows) {
    const mapped = map(row);
    if (!mapped.ok) {
      return mapped;
    }
    items.push(mapped.value);
  }
  return ok(items);
}
