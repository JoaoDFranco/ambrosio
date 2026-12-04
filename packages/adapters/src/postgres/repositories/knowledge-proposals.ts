// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL proposal repository and the review-pool ports of the exact accept: the unit and source
 * locks, the live ground-truth value, the proposal rejector and the validator context reader.
 * Proposals are inserted on the application pool, decided on the review pool and read by every
 * runtime role; the repositories are stateless, so the database role is the transaction's.
 */

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  AcceptLockedUnit,
  ConvertedMarkdownStore,
  LatestVisibleRevision,
  ProposalCandidate,
  ProposalListFilter,
  ProposalRejector,
  ProposalRepository,
  ProposalValidatorContext,
  ReviewWritePort,
  SourceFact,
  StoredProposal,
  UnitIdentity,
  ValidatorContextPort,
} from '@ambrosio/app-knowledge';
import {
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type Clock,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import {
  ADAPTATION_LOCI,
  AuthorityClassSchema,
  ProposalValidationSchema,
  type Classification,
  type TimePrecision,
  type UnitFlavourV2,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql, type Insertable, type Selectable } from 'kysely';

import type { WorkProposalTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  CLASSIFICATION_ORDER,
  highestRevisionQuery,
  isHumanActor,
  isUuid,
  requireWorkspace,
  stagedRevisionQuery,
  visibleStates,
} from './knowledge-rows.js';
import {
  cursorText,
  decodePageCursor,
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  pageOf,
  throwFailure,
  throwMapped,
} from './repository-support.js';

const StoredValidationSchema = Type.Composite([
  ProposalValidationSchema,
  Type.Object({
    extras: Type.Object({
      targetUnitId: Type.Union([Type.String(), Type.Null()]),
      originKeys: Type.Array(Type.String()),
      authorityClass: AuthorityClassSchema,
      flags: Type.Array(Type.String()),
    }),
  }),
]);

const DEFAULT_ADAPTATION_LOCUS = ADAPTATION_LOCI[0];

type ProposalRow = Selectable<WorkProposalTable> & { readonly superseded_by: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Maps a stored row onto a proposal; a row written before the exact operations exist maps to null. */
function proposalFromRow(row: ProposalRow): Result<StoredProposal | null> {
  if (
    row.op === null ||
    row.payload_hash === null ||
    row.base_rev === null ||
    row.validation === null ||
    row.risk_class === null
  ) {
    return ok(null);
  }
  const validation = decodeStored(StoredValidationSchema, row.validation, 'proposal validation');
  if (!validation.ok) {
    return validation;
  }
  const { extras, ...checks } = validation.value;
  let diff: Readonly<Record<string, unknown>> = {};
  if (row.diff !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.diff);
    } catch {
      return err(appError('schema_mismatch', 'stored proposal diff is not JSON'));
    }
    if (!isRecord(parsed)) {
      return err(appError('schema_mismatch', 'stored proposal diff is not an object'));
    }
    diff = parsed;
  }
  const evidence = decodeStored(
    Type.Array(
      Type.Object({
        sourceId: Type.String(),
        sourceKey: Type.String(),
        locator: Type.Unknown(),
        spanSha256: Type.String(),
      }),
    ),
    row.evidence,
    'proposal evidence',
  );
  if (!evidence.ok) {
    return evidence;
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    op: row.op,
    producedBy: row.produced_by,
    rationale: row.rationale,
    targetRef: row.target_ref,
    diff,
    riskClass: row.risk_class,
    evidence: evidence.value,
    status: row.status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at === null ? null : isoOf(row.decided_at),
    createdAt: isoOf(row.created_at),
    changesetId: row.changeset_id,
    baseRev: row.base_rev,
    payloadHash: row.payload_hash,
    groundTruthSha: row.ground_truth_sha,
    version: row.version,
    supersedesProposalId: row.supersedes_proposal_id,
    supersededBy: row.superseded_by,
    payload: row.payload,
    validation: checks,
    adaptationLocus: row.adaptation_locus ?? DEFAULT_ADAPTATION_LOCUS,
    extras,
    ...(row.dream_run_id === null ? {} : { dreamRunId: row.dream_run_id }),
  });
}

const PROPOSAL_COLUMNS = sql`
  p.*,
  (
    SELECT n.id
    FROM work.proposal n
    WHERE n.supersedes_proposal_id = p.id
    ORDER BY n.version DESC, n.id DESC
    LIMIT 1
  ) AS superseded_by
`;

/**
 * Kysely implementation of {@link ProposalRepository}. Inserts run on the application pool, status
 * changes on the review pool; reads work on any runtime role. A row stored before the exact
 * operations existed is invisible to every method.
 */
export class PgProposalRepository implements ProposalRepository {
  async insert(tx: Tx, proposal: StoredProposal): Promise<void> {
    if (
      proposal.status !== 'open' ||
      proposal.decidedBy !== null ||
      proposal.decidedAt !== null ||
      proposal.changesetId !== null
    ) {
      throwFailure('validation_failed', 'a proposal is stored open with no decision recorded');
    }
    const payload = jsonbOf<WorkProposalTable['payload']>(proposal.payload);
    const evidence = jsonbOf<WorkProposalTable['evidence']>(proposal.evidence);
    const validation = jsonbOf<NonNullable<WorkProposalTable['validation']>>({
      ...proposal.validation,
      extras: proposal.extras,
    });
    if (!payload.ok || !evidence.ok || !validation.ok) {
      throwFailure('validation_failed', 'proposal content is not canonical JSON');
    }
    let diff: string;
    try {
      diff = canonicalJson(proposal.diff);
    } catch {
      throwFailure('validation_failed', 'proposal diff is not canonical JSON');
    }
    const row: Insertable<WorkProposalTable> = {
      id: proposal.id,
      workspace_id: proposal.workspaceId,
      kind: proposal.kind,
      op: proposal.op,
      target_ref: proposal.targetRef,
      payload: payload.value,
      diff,
      rationale: proposal.rationale,
      evidence: evidence.value,
      produced_by: proposal.producedBy,
      status: proposal.status,
      decided_by: proposal.decidedBy,
      decided_at: proposal.decidedAt,
      risk_class: proposal.riskClass,
      base_rev: proposal.baseRev,
      payload_hash: proposal.payloadHash,
      ground_truth_sha: proposal.groundTruthSha,
      version: proposal.version,
      supersedes_proposal_id: proposal.supersedesProposalId,
      validation: validation.value,
      adaptation_locus: proposal.adaptationLocus,
      changeset_id: proposal.changesetId,
      dream_run_id: proposal.dreamRunId ?? null,
      created_at: proposal.createdAt,
      updated_at: proposal.createdAt,
    };
    try {
      await txOf(tx).insertInto('work.proposal').values(row).execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async get(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredProposal | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<ProposalRow>`
        SELECT ${PROPOSAL_COLUMNS}
        FROM work.proposal p
        WHERE p.id = ${id} AND p.workspace_id = ${workspaceId}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : proposalFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Proposals ordered by id; a row that a newer version supersedes is excluded. */
  async list(
    tx: Tx,
    workspaceId: string,
    filter: ProposalListFilter,
  ): Promise<Result<Page<StoredProposal>, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    const position = decodePageCursor(filter.cursor);
    if (!position.ok) {
      return position;
    }
    let after: string | null = null;
    if (position.value !== null) {
      const text = cursorText(position.value, 'id');
      if (!text.ok) {
        return text;
      }
      after = text.value;
    }
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 200);
    const status = filter.status ?? null;
    const kind = filter.kind ?? null;
    const dreamRunId = filter.dreamRunId ?? null;
    if (dreamRunId !== null && !isUuid(dreamRunId)) {
      return err(appError('validation_failed', 'dreamRunId must be a UUID'));
    }
    try {
      const result = await sql<ProposalRow>`
        SELECT ${PROPOSAL_COLUMNS}
        FROM work.proposal p
        WHERE p.workspace_id = ${workspaceId}
          AND p.op IS NOT NULL
          AND p.payload_hash IS NOT NULL
          AND p.base_rev IS NOT NULL
          AND p.validation IS NOT NULL
          AND p.risk_class IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM work.proposal n WHERE n.supersedes_proposal_id = p.id)
          AND (${status}::text IS NULL OR p.status = ${status}::text)
          AND (${kind}::text IS NULL OR p.kind = ${kind}::text)
          AND (${dreamRunId}::uuid IS NULL OR p.dream_run_id = ${dreamRunId}::uuid)
          AND (${after}::uuid IS NULL OR p.id > ${after}::uuid)
        ORDER BY p.id
        LIMIT ${limit + 1}
      `.execute(txOf(tx));
      const mapped: StoredProposal[] = [];
      for (const row of result.rows) {
        const proposal = proposalFromRow(row);
        if (!proposal.ok) {
          return proposal;
        }
        if (proposal.value !== null) {
          mapped.push(proposal.value);
        }
      }
      return ok(
        pageOf(
          mapped,
          limit,
          (proposal) => proposal,
          (proposal) => ({ id: proposal.id }),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async listByPayloadKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    value: string,
  ): Promise<Result<readonly StoredProposal[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<ProposalRow>`
        SELECT ${PROPOSAL_COLUMNS}
        FROM work.proposal p
        WHERE p.workspace_id = ${workspaceId}
          AND jsonb_typeof(p.payload -> ${key}::text) = 'string'
          AND p.payload ->> ${key}::text = ${value}
        ORDER BY p.id
      `.execute(txOf(tx));
      const mapped: StoredProposal[] = [];
      for (const row of result.rows) {
        const proposal = proposalFromRow(row);
        if (!proposal.ok) {
          return proposal;
        }
        if (proposal.value !== null) {
          mapped.push(proposal.value);
        }
      }
      return ok(mapped);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Compare-and-set from `open`: a second decision on the same proposal is a `conflict`. */
  async updateStatus(
    tx: Tx,
    proposal: StoredProposal,
    status: StoredProposal['status'],
    decidedBy: string | null,
    decidedAt: string | null,
    changesetId: string | null,
  ): Promise<void> {
    if (
      (status === 'accepted' || status === 'rejected') &&
      (decidedBy === null || !isHumanActor(decidedBy))
    ) {
      throwFailure('forbidden', 'a proposal is accepted or rejected by a human decider');
    }
    try {
      const updated = await sql`
        UPDATE work.proposal
        SET status = ${status},
            decided_by = ${decidedBy},
            decided_at = ${decidedAt}::timestamptz,
            changeset_id = ${changesetId}::uuid,
            updated_at = coalesce(${decidedAt}::timestamptz, now())
        WHERE id = ${proposal.id}
          AND workspace_id = ${proposal.workspaceId}
          AND status = 'open'
      `.execute(txOf(tx));
      if (updated.numAffectedRows === 0n) {
        throwFailure('conflict', 'the proposal is no longer open');
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  /** Returns the proposals of an abandoned changeset to `open` and clears their decision. */
  async reopenForChangeset(tx: Tx, changesetId: string): Promise<Result<void, AppError>> {
    if (!isUuid(changesetId)) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE work.proposal
        SET status = 'open',
            decided_by = NULL,
            decided_at = NULL,
            changeset_id = NULL,
            updated_at = now()
        WHERE changeset_id = ${changesetId}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Rejects an open proposal on the review pool; the caller appends the decision event. */
export class PgProposalRejector implements ProposalRejector {
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async reject(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly reason: string },
  ): Promise<Result<void>> {
    const checked = requireWorkspace(ctx.workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isHumanActor(ctx.actor)) {
      return err(appError('validation_failed', 'a proposal can only be rejected by a human actor'));
    }
    if (!isUuid(input.proposalId)) {
      return err(appError('not_found', 'proposal not found'));
    }
    const decidedAt = toIso(this.clock.now());
    try {
      const db = txOf(tx);
      const existing = await db
        .selectFrom('work.proposal')
        .select('id')
        .where('id', '=', input.proposalId)
        .where('workspace_id', '=', ctx.workspaceId)
        .executeTakeFirst();
      if (existing === undefined) {
        return err(appError('not_found', 'proposal not found'));
      }
      const updated = await sql`
        UPDATE work.proposal p
        SET status = 'rejected',
            decided_by = ${ctx.actor},
            decided_at = ${decidedAt}::timestamptz,
            updated_at = ${decidedAt}::timestamptz
        WHERE p.id = ${input.proposalId}
          AND p.workspace_id = ${ctx.workspaceId}
          AND p.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM work.proposal n WHERE n.supersedes_proposal_id = p.id)
      `.execute(db);
      if (updated.numAffectedRows === 0n) {
        return err(appError('conflict', 'proposal is not open', { reason: 'proposal_not_open' }));
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJson(left ?? null) === canonicalJson(right ?? null);
  } catch {
    return false;
  }
}

function identitiesEqual(left: UnitIdentity, right: UnitIdentity): boolean {
  return (
    left.classification === right.classification &&
    left.flavour === right.flavour &&
    left.brainScope === right.brainScope &&
    (left.liftTier ?? 'T2') === (right.liftTier ?? 'T2') &&
    sameJson(left.t3Meta, right.t3Meta) &&
    left.locked === right.locked &&
    left.orgRole === right.orgRole
  );
}

type LockedUnitRow = {
  readonly id: string;
  readonly key: string;
  readonly classification: string;
  readonly flavour: string;
  readonly brain_scope: string;
  readonly lift_tier: string;
  readonly t3_meta: unknown;
  readonly locked: boolean;
  readonly org_role: string | null;
};

const GROUND_TRUTH_PREFIX = 'sha256:';
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Kysely implementation of {@link ReviewWritePort} for the review role. The unit row lock is the
 * serialisation point of an accept; the revision reads below use the `(unit_id, rev)` index.
 */
export class PgReviewWritePort implements ReviewWritePort {
  async lockUnitForUpdate(tx: Tx, unitId: string): Promise<Result<AcceptLockedUnit | null>> {
    if (!isUuid(unitId)) {
      return ok(null);
    }
    try {
      return await this.lockById(tx, unitId);
    } catch (error) {
      return errOf(error);
    }
  }

  async lockUnitByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    expected: UnitIdentity,
  ): Promise<Result<AcceptLockedUnit | null>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const db = txOf(tx);
      await sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`unit-key:${workspaceId}:${key}`}, 0))
      `.execute(db);
      const found = await db
        .selectFrom('brain.knowledge_unit')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('key', '=', key)
        .executeTakeFirst();
      if (found === undefined) {
        return ok(null);
      }
      const locked = await this.lockById(tx, found.id);
      if (!locked.ok || locked.value === null) {
        return locked;
      }
      if (locked.value.visibleRev === 0 && !identitiesEqual(locked.value.identity, expected)) {
        return err(
          appError('conflict', 'the key belongs to a unit with a different identity', {
            reason: 'unit_identity_differs',
            key,
          }),
        );
      }
      return locked;
    } catch (error) {
      return errOf(error);
    }
  }

  private async lockById(tx: Tx, unitId: string): Promise<Result<AcceptLockedUnit | null>> {
    const db = txOf(tx);
    const locked = await sql<LockedUnitRow>`
      SELECT id, key, classification, flavour, brain_scope, lift_tier, t3_meta, locked, org_role
      FROM brain.knowledge_unit
      WHERE id = ${unitId}
      FOR UPDATE
    `.execute(db);
    const unit = locked.rows[0];
    if (unit === undefined) {
      return ok(null);
    }
    const highest = await highestRevisionQuery(unitId).execute(db);
    const staged = await stagedRevisionQuery(unitId).execute(db);
    const visible = (await visibleStates(db, [unitId])).get(unitId);
    return ok({
      unitId: unit.id,
      key: unit.key,
      visibleRevisionId: visible?.revision_id ?? null,
      visibleRev: visible?.rev ?? 0,
      visibleUnitStatus: visible?.unit_status ?? null,
      maxRev: highest.rows[0]?.highest ?? 0,
      hasStagedRevision: staged.rows[0]?.staged === true,
      identity: {
        classification: unit.classification,
        flavour: unit.flavour,
        brainScope: unit.brain_scope,
        liftTier: unit.lift_tier,
        t3Meta: unit.t3_meta,
        locked: unit.locked,
        orgRole: unit.org_role,
      },
    });
  }

  async sourceFacts(tx: Tx, sourceIds: readonly string[]): Promise<Result<readonly SourceFact[]>> {
    const ids = [...new Set(sourceIds)].filter(isUuid).sort();
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<{
        id: string;
        content_hash: string;
        deleted: boolean;
        corrected: boolean;
      }>`
        SELECT s.id,
               s.content_hash,
               EXISTS (
                 SELECT 1 FROM work.source_event e WHERE e.source_id = s.id AND e.kind = 'deleted'
               ) AS deleted,
               EXISTS (
                 SELECT 1 FROM work.source_event e WHERE e.source_id = s.id AND e.kind = 'corrected'
               ) AS corrected
        FROM work.source s
        WHERE s.id = ANY (${ids}::uuid[])
        ORDER BY s.id
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          sourceId: row.id,
          sourceKey: row.content_hash,
          hasDeletedEvent: row.deleted,
          hasCorrectedEvent: row.corrected,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * The live ground-truth value of the source named by `locator`: the content hash of the newest
   * capture that shares its workspace, kind and origin key (the source row itself when no capture
   * is recorded), formatted by the locator's authority class. A source that is gone, or whose
   * class carries no ground truth, yields null.
   */
  async currentGroundTruthSha(tx: Tx, locator: string): Promise<Result<string | null>> {
    if (!isUuid(locator)) {
      return ok(null);
    }
    try {
      const result = await sql<{ content_hash: string; kind: string }>`
        SELECT live.content_hash, loc.kind
        FROM work.source loc
        JOIN work.source live ON live.id = coalesce(
          (
            SELECT c.source_id
            FROM work.source_capture c
            WHERE c.workspace_id = loc.workspace_id
              AND c.kind = loc.kind
              AND c.origin_key = loc.origin_key
            ORDER BY c.captured_at DESC, c.id DESC
            LIMIT 1
          ),
          loc.id
        )
        WHERE loc.id = ${locator}
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const hex = row.content_hash.startsWith(GROUND_TRUTH_PREFIX)
        ? row.content_hash.slice(GROUND_TRUTH_PREFIX.length)
        : row.content_hash;
      if (!SHA256_HEX.test(hex)) {
        return ok(null);
      }
      switch (row.kind) {
        case 'code':
        case 'test':
          return ok(`git:${hex}`);
        case 'schema':
          return ok(`ddl:sha256:${hex}`);
        default:
          return ok(null);
      }
    } catch (error) {
      return errOf(error);
    }
  }

  async raiseUnitClassification(
    tx: Tx,
    unitId: string,
    classification: Classification,
  ): Promise<Result<void>> {
    if (!isUuid(unitId)) {
      return err(appError('not_found', 'unit not found'));
    }
    try {
      await sql`SELECT brain.raise_unit_classification(${unitId}::uuid, ${classification})`.execute(
        txOf(tx),
      );
      return ok(undefined);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === '23514') {
        return err(appError('precondition_failed', 'the classification is not more restrictive'));
      }
      if (code === 'P0002') {
        return err(appError('not_found', 'unit not found'));
      }
      return errOf(error);
    }
  }

  /** Shared source locks in ascending id order, held until the transaction ends. */
  async lockSourcesShared(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>> {
    const ids = [...new Set(sourceIds)].sort();
    try {
      const db = txOf(tx);
      for (const id of ids) {
        await sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended(${`source:${id}`}, 0))
        `.execute(db);
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

/** The settings a validator context reader needs; the flavour schemas come from the loaded packs. */
export type ValidatorContextSettings = {
  readonly workspaceId: string;
  /** Flavour schemas by namespaced key, for example `core/business-rule`. */
  readonly flavours: ReadonlyMap<string, UnitFlavourV2>;
  readonly allowedScopePrefixes: readonly string[];
  /** Reads the text a locator addresses; the converted markdown of the source, by source id. */
  readonly snapshots: Pick<ConvertedMarkdownStore, 'get'>;
};

const TIME_PRECISIONS: readonly TimePrecision[] = ['year', 'month', 'day', 'instant'];
const CLASSIFICATION_NAMES: readonly string[] = CLASSIFICATION_ORDER;

function textOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function classificationOf(value: unknown): Classification | null {
  return CLASSIFICATION_ORDER.find((name) => name === value) ?? null;
}

type NamedUnit = { readonly id?: string; readonly key?: string };

function flavourNameOf(payload: Record<string, unknown>, body: Record<string, unknown>): string {
  const declared = textOf(payload['flavour']);
  if (declared !== null && declared.length > 0) {
    return declared;
  }
  const inBody = textOf(body['flavour']);
  if (inBody !== null && inBody.length > 0) {
    return inBody;
  }
  return 'concept';
}

function findFlavour(
  flavours: ReadonlyMap<string, UnitFlavourV2>,
  name: string,
): UnitFlavourV2 | undefined {
  const exact = flavours.get(name);
  if (exact !== undefined) {
    return exact;
  }
  for (const [key, flavour] of flavours) {
    if (key.endsWith(`/${name}`)) {
      return flavour;
    }
  }
  return undefined;
}

/**
 * Finds where a cited quote sits in the snapshot text. A locator that carries character offsets
 * is used as given; a section, page or path locator has none, so the quote is looked up in the
 * text. A quote that cannot be found is placed where it does not match, so the span check fails.
 */
function spanFor(
  text: string | null,
  locator: unknown,
  quote: string,
): {
  readonly snapshotText: string;
  readonly start: number;
  readonly end: number;
} {
  if (text === null) {
    return { snapshotText: '', start: 0, end: quote.length };
  }
  if (isRecord(locator)) {
    const { start, end } = locator;
    if (Number.isInteger(start) && Number.isInteger(end)) {
      return { snapshotText: text, start: Number(start), end: Number(end) };
    }
  }
  const raw = text.indexOf(quote);
  if (raw >= 0) {
    return { snapshotText: text, start: raw, end: raw + quote.length };
  }
  const folded = text.replaceAll('\r\n', '\n');
  const foldedQuote = quote.replaceAll('\r\n', '\n');
  const at = folded.indexOf(foldedQuote);
  if (at >= 0) {
    return { snapshotText: folded, start: at, end: at + foldedQuote.length };
  }
  return { snapshotText: text, start: 0, end: quote.length };
}

/**
 * Kysely implementation of {@link ValidatorContextPort} for the read role. It reads sources and
 * the visibility functions only, never `brain.ku_revision`. The neighbour search that feeds the
 * update classifier is not part of the context, so `update` is always null. A source
 * reclassification recorded after capture is not visible to this role; it is applied when the
 * proposal is accepted.
 */
export class PgValidatorContextReader implements ValidatorContextPort {
  private readonly settings: ValidatorContextSettings;

  constructor(settings: ValidatorContextSettings) {
    this.settings = settings;
  }

  async load(tx: Tx, candidate: ProposalCandidate): Promise<Result<ProposalValidatorContext>> {
    const proposal = candidate.proposal;
    const checked = requireWorkspace(proposal.workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (proposal.workspaceId !== this.settings.workspaceId) {
      return err(appError('forbidden', 'the proposal belongs to another workspace'));
    }
    const payload = isRecord(proposal.payload) ? proposal.payload : {};
    const body = isRecord(payload['body']) ? payload['body'] : {};
    const flavour = findFlavour(this.settings.flavours, flavourNameOf(payload, body));
    if (flavour === undefined) {
      return err(appError('validation_failed', 'the flavour of the proposal is not registered'));
    }
    const classification = classificationOf(payload['classification']);
    if (classification === null) {
      return err(
        appError('validation_failed', 'the proposal does not carry a known classification'),
      );
    }
    const entries = (Array.isArray(payload['evidence']) ? payload['evidence'] : []).filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) && typeof entry['sourceId'] === 'string',
    );
    try {
      const db = txOf(tx);
      const sourceIds = [...new Set(entries.map((entry) => String(entry['sourceId'])))].filter(
        isUuid,
      );
      const sources =
        sourceIds.length === 0
          ? []
          : (
              await sql<{ id: string; classification: string }>`
                SELECT id, classification
                FROM work.source
                WHERE id = ANY (${sourceIds}::uuid[]) AND workspace_id = ${proposal.workspaceId}
              `.execute(db)
            ).rows;
      const classificationBySource = new Map(sources.map((row) => [row.id, row.classification]));
      const textBySource = new Map<string, string | null>();
      for (const id of classificationBySource.keys()) {
        const text = await this.settings.snapshots.get(id);
        if (!text.ok) {
          return text;
        }
        textBySource.set(id, text.value);
      }
      const spans: ProposalValidatorContext['spans'][number][] = [];
      const evidenceClassifications: Classification[] = [];
      for (const entry of entries) {
        const sourceId = String(entry['sourceId']);
        const known = classificationBySource.get(sourceId);
        evidenceClassifications.push(
          known !== undefined && CLASSIFICATION_NAMES.includes(known)
            ? (classificationOf(known) ?? 'restricted')
            : 'restricted',
        );
        const quote = textOf(entry['quote']);
        if (quote === null || quote.length === 0) {
          continue;
        }
        const span = spanFor(textBySource.get(sourceId) ?? null, entry['locator'], quote);
        spans.push({
          snapshotText: span.snapshotText,
          locator: { start: span.start, end: span.end },
          quote,
          quoteSha256: sha256Hex(quote),
        });
      }
      const relationTargets = await this.relationTargets(tx, candidate, payload);
      if (!relationTargets.ok) {
        return relationTargets;
      }
      const precision = TIME_PRECISIONS.find((value) => value === payload['precision']) ?? null;
      return ok({
        spans,
        relationTargets: relationTargets.value,
        flavour,
        body,
        validFrom: textOf(payload['validFrom']),
        validTo: textOf(payload['validTo']),
        precision,
        unitKey: proposal.target.unitKey ?? '',
        allowedScopePrefixes: this.settings.allowedScopePrefixes,
        classification,
        evidenceClassifications,
        update: null,
      });
    } catch (error) {
      return errOf(error);
    }
  }

  private async relationTargets(
    tx: Tx,
    candidate: ProposalCandidate,
    payload: Record<string, unknown>,
  ): Promise<Result<ProposalValidatorContext['relationTargets']>> {
    const { proposal } = candidate;
    const named: NamedUnit[] = [];
    for (const field of ['toUnitId', 'refinesUnitId', 'supersedesUnitId']) {
      const id = textOf(payload[field]);
      if (id !== null) {
        named.push({ id });
      }
    }
    if (proposal.op !== 'ADD') {
      if (proposal.target.unitId !== null) {
        named.push({ id: proposal.target.unitId });
      } else if (proposal.target.unitKey !== null) {
        named.push({ key: proposal.target.unitKey });
      }
    }
    const mergeAway = payload['mergeAwayKeys'];
    if (Array.isArray(mergeAway)) {
      for (const key of mergeAway) {
        if (typeof key === 'string') {
          named.push({ key });
        }
      }
    }
    if (named.length === 0) {
      return ok([]);
    }
    const ids = [
      ...new Set(named.flatMap((unit) => (unit.id === undefined ? [] : [unit.id]))),
    ].filter(isUuid);
    const keys = [...new Set(named.flatMap((unit) => (unit.key === undefined ? [] : [unit.key])))];
    const db = txOf(tx);
    const rows = (
      await sql<{ id: string; key: string; confidence: string }>`
        SELECT id, key, confidence
        FROM brain.knowledge_unit
        WHERE workspace_id = ${proposal.workspaceId}
          AND (id = ANY (${ids}::uuid[]) OR key = ANY (${keys}::text[]))
      `.execute(db)
    ).rows;
    const states = await visibleStates(
      db,
      rows.map((row) => row.id),
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const targets: {
      unitKey: string;
      status: ProposalValidatorContext['relationTargets'][number]['status'];
    }[] = [];
    const seen = new Set<string>();
    for (const unit of named) {
      const row = unit.id !== undefined ? byId.get(unit.id) : byKey.get(unit.key ?? '');
      const label = row?.key ?? unit.id ?? unit.key ?? '';
      if (seen.has(label)) {
        continue;
      }
      seen.add(label);
      if (row === undefined) {
        targets.push({ unitKey: label, status: null });
        continue;
      }
      const state = states.get(row.id);
      if (state === undefined) {
        targets.push({ unitKey: row.key, status: 'proposed' });
      } else if (
        state.unit_status === 'accepted' &&
        (row.confidence === 'disputed' || row.confidence === 'stale')
      ) {
        targets.push({ unitKey: row.key, status: row.confidence });
      } else {
        targets.push({ unitKey: row.key, status: state.unit_status });
      }
    }
    return ok(targets);
  }

  async latestVisible(
    tx: Tx,
    unitKey: string,
    baseRev?: number,
  ): Promise<Result<LatestVisibleRevision | null>> {
    try {
      const db = txOf(tx);
      const unit = await db
        .selectFrom('brain.knowledge_unit')
        .select('id')
        .where('workspace_id', '=', this.settings.workspaceId)
        .where('key', '=', unitKey)
        .executeTakeFirst();
      if (unit === undefined) {
        return ok(null);
      }
      const result = await sql<{
        id: string;
        rev: number;
        statement: string;
        body: unknown;
      }>`
        SELECT r.id, r.rev, r.statement, r.body
        FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[${unit.id}]::uuid[]) r
        ORDER BY r.rev DESC
      `.execute(db);
      const latest = result.rows[0];
      if (latest === undefined) {
        return ok(null);
      }
      const project = (row: { statement: string; body: unknown }): unknown => ({
        statement: row.statement,
        body: row.body,
      });
      const baseline =
        baseRev === undefined ? undefined : result.rows.find((row) => row.rev === baseRev);
      return ok({
        revisionId: latest.id,
        rev: latest.rev,
        statement: latest.statement,
        payload: project(latest),
        ...(baseline !== undefined ? { baselinePayload: project(baseline) } : {}),
      });
    } catch (error) {
      return errOf(error);
    }
  }
}
