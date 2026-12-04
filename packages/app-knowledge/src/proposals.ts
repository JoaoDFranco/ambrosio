// SPDX-License-Identifier: Apache-2.0
// Proposal decisions, the stored proposal mapping and the staged write sequence of an accept.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  acceptRevision,
  canonicalOrigin,
  createRevision,
  createUnit,
  deprecate,
  isHumanActor,
  supersede,
  transitionUnit,
  validateEvidence,
  type CreateRevisionInput,
  type EvidenceLocator,
  type KnowledgeUnit,
  type KuRevision,
  type RevisionOrigin,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  assertNever,
  err,
  ok,
  PAYLOAD_HASH_PREFIX,
  sha256Hex,
  toIso,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  ClassificationSchema,
  ConfidenceSchema,
  EVIDENCE_STANCES,
  HALF_LIFE_CLASSES,
  KU_RELATION_TYPES,
  KnowledgeUnitScope,
  TIME_PRECISIONS,
  validate,
  type ProposalKind,
  type ProposalOpV2,
  type ProposalStatus,
  type ProposalV2,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

import type { AcceptLockedUnit, ReviewWritePort, UnitIdentity } from './ports/accept';
import type {
  RevisionUnitStatus,
  StoredEvidence,
  StoredProposal,
  StoredProposalEvidence,
  StoredRevision,
  UnitProposalPayload,
  UnitRepository,
} from './ports/knowledge';

export const PROPOSAL_DECISIONS = ['accept', 'edit', 'merge', 'reject'] as const;
export type ProposalDecisionKind = (typeof PROPOSAL_DECISIONS)[number];

export type ProposalDecision =
  | { readonly kind: 'accept'; readonly approvalId?: string | undefined }
  | { readonly kind: 'edit'; readonly statement: string; readonly body: Record<string, unknown> }
  | { readonly kind: 'merge' }
  | { readonly kind: 'reject'; readonly reason?: string };

export type ProposalId = string;

export type DecisionOutcome = {
  readonly proposalId: ProposalId;
  readonly status: 'accepted' | 'rejected';
  readonly revisionId: string | null;
  readonly unitKey: string;
  readonly changesetId: string | null;
};

/** Default chosen: automated actors identify themselves with these prefixes. */
export const MACHINE_ACTOR_PREFIXES = ['run:', 'job:'] as const;

export function isMachineActorId(actor: string): boolean {
  const trimmed = actor.trim().toLowerCase();
  return MACHINE_ACTOR_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const KU_PROPOSAL_KINDS: readonly ProposalKind[] = [
  'ku_create',
  'ku_update',
  'ku_merge',
  'ku_deprecate',
  'relation',
];

/** True for the proposal kinds whose acceptance changes a unit or a relation between units. */
export function isUnitProposalKind(kind: ProposalKind): boolean {
  return KU_PROPOSAL_KINDS.includes(kind);
}

/**
 * The stored kind of an operation. The kind column is not widened for the later operations, so
 * CORROBORATE, SUPERSEDE and CONTEST are stored as `ku_update` and keep their own `op`.
 */
export function proposalKindForOp(op: ProposalOpV2): ProposalKind {
  switch (op) {
    case 'ADD':
      return 'ku_create';
    case 'DEPRECATE':
      return 'ku_deprecate';
    case 'MERGE':
      return 'ku_merge';
    case 'LINK':
      return 'relation';
    case 'UPDATE':
    case 'NOOP':
    case 'SPLIT':
    case 'MOVE':
    case 'CORROBORATE':
    case 'SUPERSEDE':
    case 'CONTEST':
      return 'ku_update';
    default:
      return assertNever(op);
  }
}

/** Key of the unit that a SUPERSEDE proposal creates next to its incumbent. */
export function supersedingUnitKey(incumbentKey: string, payloadHash: string): string {
  const hex = payloadHash.startsWith(PAYLOAD_HASH_PREFIX)
    ? payloadHash.slice(PAYLOAD_HASH_PREFIX.length)
    : payloadHash;
  return `${incumbentKey}.superseded-by.${hex.slice(0, 12)}`;
}

export type ProposalStorageMeta = {
  readonly producedBy: string;
  readonly createdAt: Iso8601;
  readonly status?: ProposalStatus;
};

function payloadEvidenceRows(payload: unknown): readonly StoredProposalEvidence[] {
  if (!isRecord(payload) || !Array.isArray(payload.evidence)) {
    return [];
  }
  const rows: StoredProposalEvidence[] = [];
  for (const entry of payload.evidence as readonly unknown[]) {
    if (!isRecord(entry) || typeof entry.sourceId !== 'string') {
      continue;
    }
    rows.push({
      sourceId: entry.sourceId,
      sourceKey: typeof entry.sourceKey === 'string' ? entry.sourceKey : '',
      locator: entry.locator ?? null,
      spanSha256: sha256Hex(typeof entry.quote === 'string' ? entry.quote : ''),
    });
  }
  return rows;
}

/** Maps a proposal onto the `work.proposal` row shape; NOOP proposals are never stored. */
export function toStoredProposal(proposal: ProposalV2, meta: ProposalStorageMeta): StoredProposal {
  if (proposal.op === 'NOOP') {
    throw new Error('a NOOP proposal is never stored');
  }
  const payload = isRecord(proposal.payload) ? proposal.payload : {};
  const status = meta.status ?? 'open';
  return Object.freeze({
    id: proposal.id,
    workspaceId: proposal.workspaceId,
    kind: proposal.kind,
    op: proposal.op,
    producedBy: meta.producedBy,
    rationale: typeof payload.rationale === 'string' ? payload.rationale : '',
    targetRef: proposal.target.unitKey,
    diff: isRecord(payload.patch) ? payload.patch : {},
    riskClass: proposal.riskClass,
    evidence: payloadEvidenceRows(proposal.payload),
    status,
    decidedBy: null,
    decidedAt: null,
    createdAt: meta.createdAt,
    changesetId: null,
    baseRev: proposal.baseRev,
    payloadHash: proposal.payloadHash,
    groundTruthSha: proposal.groundTruthSha ?? null,
    version: proposal.version,
    supersedesProposalId: proposal.supersedesProposalId,
    supersededBy: null,
    payload: proposal.payload,
    validation: proposal.validation,
    adaptationLocus: proposal.adaptationLocus,
    extras: {
      targetUnitId: proposal.target.unitId,
      originKeys: proposal.originKeys,
      authorityClass: proposal.authorityClass,
      flags: proposal.flags,
    },
  });
}

/** Maps a stored row back onto the proposal that was written. */
export function fromStoredProposal(stored: StoredProposal): ProposalV2 {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    kind: stored.kind,
    op: stored.op,
    target: { unitId: stored.extras.targetUnitId, unitKey: stored.targetRef },
    baseRev: stored.baseRev,
    payload: stored.payload,
    payloadHash: stored.payloadHash,
    ...(stored.groundTruthSha !== null ? { groundTruthSha: stored.groundTruthSha } : {}),
    authorityClass: stored.extras.authorityClass,
    validation: stored.validation,
    riskClass: stored.riskClass,
    adaptationLocus: stored.adaptationLocus,
    version: stored.version,
    supersedesProposalId: stored.supersedesProposalId,
    flags: [...stored.extras.flags],
    originKeys: [...stored.extras.originKeys],
  };
}

const ORIGINS = ['human', 'machine', 'mixed'] as const;
const CONTEST_DECISIONS = ['supersede', 'coexist'] as const;

const PayloadEvidenceSchema = Type.Object({
  sourceId: Type.String({ minLength: 1 }),
  sourceKey: Type.Optional(Type.String()),
  locator: Type.Unknown(),
  quote: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  stance: Type.Union(EVIDENCE_STANCES.map((value) => Type.Literal(value))),
});

const NullableString = Type.Union([Type.String(), Type.Null()]);

const UnitProposalPayloadSchema = Type.Object({
  origin: Type.Union(ORIGINS.map((value) => Type.Literal(value))),
  schemaId: Type.String({ minLength: 1 }),
  body: Type.Record(Type.String(), Type.Unknown()),
  statement: Type.String({ minLength: 1 }),
  humanStatement: NullableString,
  machineStatement: NullableString,
  dok: Type.Union([
    Type.Literal(1),
    Type.Literal(2),
    Type.Literal(3),
    Type.Literal(4),
    Type.Null(),
  ]),
  classification: ClassificationSchema,
  halfLife: Type.Union(HALF_LIFE_CLASSES.map((value) => Type.Literal(value))),
  confidence: ConfidenceSchema,
  scope: KnowledgeUnitScope,
  flavour: Type.Optional(Type.String({ minLength: 1 })),
  validFrom: Type.Optional(NullableString),
  validTo: Type.Optional(NullableString),
  precision: Type.Optional(
    Type.Union([Type.Union(TIME_PRECISIONS.map((value) => Type.Literal(value))), Type.Null()]),
  ),
  rationale: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.Array(PayloadEvidenceSchema)),
  groundTruthSourceId: Type.Optional(Type.String({ minLength: 1 })),
  mergeAwayKeys: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  blueprintVersion: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  refinesUnitId: Type.Optional(Type.String({ minLength: 1 })),
  supersedesUnitId: Type.Optional(Type.String({ minLength: 1 })),
  supersedesBaseRev: Type.Optional(Type.Integer({ minimum: 0 })),
  relation: Type.Optional(Type.Union(KU_RELATION_TYPES.map((value) => Type.Literal(value)))),
  toUnitId: Type.Optional(Type.String({ minLength: 1 })),
  brainScope: Type.Optional(Type.String({ minLength: 1 })),
  liftTier: Type.Optional(NullableString),
  t3Meta: Type.Optional(Type.Unknown()),
  orgRole: Type.Optional(NullableString),
  lockedUnit: Type.Optional(Type.Boolean()),
  resolvesContest: Type.Optional(Type.String({ minLength: 1 })),
  decision: Type.Optional(Type.Union(CONTEST_DECISIONS.map((value) => Type.Literal(value)))),
});

const LinkProposalPayloadSchema = Type.Object({
  origin: Type.Union(ORIGINS.map((value) => Type.Literal(value))),
  relation: Type.Union(KU_RELATION_TYPES.map((value) => Type.Literal(value))),
  toUnitId: Type.String({ minLength: 1 }),
  validFrom: Type.Optional(NullableString),
  validTo: Type.Optional(NullableString),
  rationale: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.Array(PayloadEvidenceSchema)),
});

export type LinkProposalPayload = {
  readonly origin: RevisionOrigin;
  readonly relation: (typeof KU_RELATION_TYPES)[number];
  readonly toUnitId: string;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
};

/** Validates the payload of a unit-bearing proposal; the payload is untrusted data. */
export function parseUnitPayload(payload: unknown): Result<UnitProposalPayload, AppError> {
  return validate(UnitProposalPayloadSchema, payload);
}

export function parseLinkPayload(payload: unknown): Result<LinkProposalPayload, AppError> {
  return validate(LinkProposalPayloadSchema, payload);
}

export function validateMachineProposalPayload(
  payload: Pick<UnitProposalPayload, 'origin' | 'blueprintVersion' | 'model'>,
): Result<void, AppError> {
  if (payload.origin !== 'machine') {
    return ok(undefined);
  }
  if (
    payload.blueprintVersion === undefined ||
    payload.blueprintVersion.length === 0 ||
    payload.model === undefined ||
    payload.model.length === 0
  ) {
    return err(
      appError('validation_failed', 'machine proposals require blueprint version and model'),
    );
  }
  return ok(undefined);
}

function inferFlavour(payload: UnitProposalPayload): string {
  if (payload.flavour !== undefined) {
    return payload.flavour;
  }
  const flavour = payload.body.flavour;
  if (typeof flavour === 'string' && flavour.length > 0) {
    return flavour;
  }
  return 'concept';
}

/** The identity columns that new content for a unit key must agree with. */
export function unitIdentityFromPayload(payload: UnitProposalPayload): UnitIdentity {
  return {
    classification: payload.classification,
    flavour: inferFlavour(payload),
    brainScope: payload.brainScope ?? 'personal',
    liftTier: payload.liftTier === undefined ? 'T2' : payload.liftTier,
    t3Meta: payload.t3Meta ?? null,
    locked: payload.lockedUnit ?? false,
    orgRole: payload.orgRole ?? null,
  };
}

function revisionActorFromStored(parent: StoredRevision): CreateRevisionInput['actor'] {
  if (parent.origin === 'machine' || parent.origin === 'mixed') {
    return {
      kind: 'machine',
      runId: parent.runId ?? 'machine',
      blueprintVersion: parent.blueprintVersion ?? '0.0.0',
      model: parent.model ?? 'unknown',
    };
  }
  return { kind: 'human', userId: parent.actor };
}

function revisionActorFromProposal(
  producedBy: string,
  payload: UnitProposalPayload,
): Result<CreateRevisionInput['actor'], AppError> {
  if (payload.origin === 'machine' || payload.origin === 'mixed') {
    const blueprintVersion = payload.blueprintVersion;
    const model = payload.model;
    if (
      blueprintVersion === undefined ||
      blueprintVersion.length === 0 ||
      model === undefined ||
      model.length === 0
    ) {
      return err(
        appError('validation_failed', 'machine proposals require blueprint version and model'),
      );
    }
    const runId = producedBy.startsWith('run:')
      ? producedBy.slice('run:'.length)
      : producedBy.startsWith('job:')
        ? producedBy.slice('job:'.length)
        : 'machine';
    return ok({ kind: 'machine', runId, blueprintVersion, model });
  }
  return ok({ kind: 'human', userId: producedBy });
}

export type AcceptEnv = {
  readonly deps: AppDeps;
  readonly units: UnitRepository;
  readonly review: ReviewWritePort;
  readonly ctx: UseCaseContext;
};

/** Where the revisions of one accepted proposal go, computed from the locked unit rows. */
export type AcceptWriteTarget = {
  readonly changesetId: string;
  readonly rev: number;
  readonly parentRevisionId: string | null;
  readonly primary: AcceptLockedUnit | null;
  readonly locked: ReadonlyMap<string, AcceptLockedUnit>;
};

export type WrittenRevision = {
  readonly unitId: string;
  readonly unitKey: string;
  readonly rev: number;
  readonly revisionId: string;
};

export type AcceptedWrite = { readonly revisions: readonly WrittenRevision[] };

type ResolvedEvidence = {
  readonly sourceId: string;
  readonly sourceKey: string;
  readonly locator: EvidenceLocator;
  readonly quote: string | null;
  readonly stance: StoredEvidence['stance'];
};

type RevisionPlan = {
  readonly unit: KnowledgeUnit;
  readonly rev: number;
  readonly parent: StoredRevision | null;
  readonly input: CreateRevisionInput;
  readonly unitStatus: RevisionUnitStatus;
  readonly supersededBy: string | null;
  readonly validity: {
    readonly validFrom: Iso8601 | null;
    readonly validTo: Iso8601 | null;
    readonly precision: StoredRevision['validFromPrecision'];
  };
  readonly ownEvidence: readonly ResolvedEvidence[];
  readonly copyParentEvidence: boolean;
  readonly guardDepth: boolean;
};

type WrittenPlan = {
  readonly written: WrittenRevision;
  readonly revision: StoredRevision;
};

function unitView(
  unit: KnowledgeUnit,
  locked: AcceptLockedUnit | null,
  supersededBy: string | null,
): KnowledgeUnit {
  if (locked === null) {
    return unit;
  }
  return Object.freeze({
    ...unit,
    status: locked.visibleUnitStatus ?? 'proposed',
    currentRevisionId: locked.visibleRevisionId,
    supersededBy,
  });
}

async function loadParent(
  env: AcceptEnv,
  tx: Tx,
  locked: AcceptLockedUnit,
): Promise<Result<StoredRevision | null, AppError>> {
  if (locked.visibleRevisionId === null) {
    return ok(null);
  }
  const loaded = await env.units.getRevisionById(tx, env.ctx.workspaceId, locked.visibleRevisionId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value === null) {
    return err(
      appError('invariant_violated', 'the visible revision of the unit could not be loaded', {
        unitId: locked.unitId,
      }),
    );
  }
  return ok(loaded.value);
}

async function resolveOwnEvidence(
  env: AcceptEnv,
  tx: Tx,
  payload: { readonly evidence?: UnitProposalPayload['evidence'] },
): Promise<Result<readonly ResolvedEvidence[], AppError>> {
  const entries = payload.evidence ?? [];
  if (entries.length === 0) {
    return ok([]);
  }
  const validated: {
    sourceId: string;
    locator: EvidenceLocator;
    quote: string | null;
    stance: StoredEvidence['stance'];
  }[] = [];
  for (const entry of entries) {
    const checked = validateEvidence({
      sourceId: entry.sourceId,
      locator: entry.locator,
      quote: entry.quote ?? null,
      stance: entry.stance,
    });
    if (!checked.ok) {
      return checked;
    }
    validated.push(checked.value);
  }
  const sourceIds = [...new Set(validated.map((row) => row.sourceId))].sort();
  const locked = await env.review.lockSourcesShared(tx, sourceIds);
  if (!locked.ok) {
    return locked;
  }
  const facts = await env.review.sourceFacts(tx, sourceIds);
  if (!facts.ok) {
    return facts;
  }
  const byId = new Map(facts.value.map((fact) => [fact.sourceId, fact]));
  for (const sourceId of sourceIds) {
    const fact = byId.get(sourceId);
    if (fact === undefined) {
      return err(
        appError('precondition_failed', 'an evidence source no longer exists', { sourceId }),
      );
    }
    if (fact.hasDeletedEvent || fact.hasCorrectedEvent) {
      return err(
        appError(
          'precondition_failed',
          'an evidence source was deleted or corrected after the proposal was written',
          { sourceId },
        ),
      );
    }
  }
  const rows: ResolvedEvidence[] = [];
  for (const row of validated) {
    const fact = byId.get(row.sourceId);
    if (fact === undefined) {
      continue;
    }
    rows.push({
      sourceId: row.sourceId,
      sourceKey: fact.sourceKey,
      locator: row.locator,
      quote: row.quote,
      stance: row.stance,
    });
  }
  return ok(rows);
}

async function copyForwardEvidence(
  env: AcceptEnv,
  tx: Tx,
  parent: StoredRevision,
  revisionId: string,
  keepSupportLabel: boolean,
): Promise<Result<readonly StoredEvidence[], AppError>> {
  const everything = await env.units.listEvidenceForRevision(tx, env.ctx.workspaceId, parent.id, {
    includeWithdrawn: true,
  });
  if (!everything.ok) {
    return everything;
  }
  const sourceIds = [...new Set(everything.value.map((row) => row.sourceId))].sort();
  const locked = await env.review.lockSourcesShared(tx, sourceIds);
  if (!locked.ok) {
    return locked;
  }
  const live = await env.units.listEvidenceForRevision(tx, env.ctx.workspaceId, parent.id);
  if (!live.ok) {
    return live;
  }
  return ok(
    live.value
      .filter((row) => row.withdrawnAt === null)
      .map((row) =>
        Object.freeze({
          ...row,
          id: env.deps.ids.next(),
          revisionId,
          supportLabel: keepSupportLabel ? row.supportLabel : null,
          withdrawnAt: null,
        }),
      ),
  );
}

async function writeRevision(
  env: AcceptEnv,
  tx: Tx,
  target: { readonly changesetId: string; readonly lockedUnit: AcceptLockedUnit | null },
  plan: RevisionPlan,
  transition: (revision: KuRevision) => Result<unknown, AppError>,
): Promise<Result<WrittenPlan, AppError>> {
  const { deps, units, ctx } = env;
  const now = toIso(deps.clock.now());
  const drafted = createRevision(plan.unit, plan.input, plan.parent, deps.ids, deps.clock, {
    rev: plan.rev,
    parentRevisionId: plan.parent === null ? null : plan.parent.id,
  });
  if (!drafted.ok) {
    return drafted;
  }
  let copied: readonly StoredEvidence[] = [];
  if (plan.copyParentEvidence && plan.parent !== null) {
    const forward = await copyForwardEvidence(
      env,
      tx,
      plan.parent,
      drafted.value.id,
      plan.parent.statement === plan.input.statement,
    );
    if (!forward.ok) {
      return forward;
    }
    copied = forward.value;
  }
  const own: readonly StoredEvidence[] = plan.ownEvidence.map((row) =>
    Object.freeze({
      id: deps.ids.next(),
      revisionId: drafted.value.id,
      sourceId: row.sourceId,
      locator: row.locator,
      quote: row.quote,
      stance: row.stance,
      sourceKey: row.sourceKey,
      supportLabel: null,
      withdrawnAt: null,
    }),
  );
  const evidence = [...copied, ...own];
  const accepted = acceptRevision(
    drafted.value,
    plan.unit,
    { decidedBy: ctx.actor, decidedAt: now },
    evidence,
  );
  if (!accepted.ok) {
    return accepted;
  }
  if (
    plan.guardDepth &&
    (plan.unit.dok === 3 || plan.unit.dok === 4) &&
    accepted.value.origin !== 'human'
  ) {
    return err(
      appError(
        'invariant_violated',
        'depth three and four statements need a human edit before they become canonical',
      ),
    );
  }
  const moved = transition(accepted.value);
  if (!moved.ok) {
    return moved;
  }
  const confirmed = canonicalOrigin(accepted.value) === 'human' || isHumanActor(ctx.actor);
  const stored: StoredRevision = Object.freeze({
    ...accepted.value,
    changesetId: target.changesetId,
    restoresChangesetId: null,
    unitStatus: plan.unitStatus,
    supersededBy: plan.supersededBy,
    humanConfirmed: (plan.parent?.humanConfirmed ?? false) || confirmed,
    validFrom: plan.validity.validFrom,
    validTo: plan.validity.validTo,
    validFromPrecision: plan.validity.precision,
    validToPrecision: plan.validity.precision,
  });
  await units.insertRevision(tx, stored);
  for (const row of evidence) {
    await units.insertEvidence(tx, row);
  }
  return ok({
    written: {
      unitId: plan.unit.id,
      unitKey: plan.unit.key,
      rev: stored.rev,
      revisionId: stored.id,
    },
    revision: stored,
  });
}

function contentInput(
  producedBy: string,
  payload: UnitProposalPayload,
  changeKind: CreateRevisionInput['changeKind'],
  reason: string,
): Result<CreateRevisionInput, AppError> {
  const actor = revisionActorFromProposal(producedBy, payload);
  if (!actor.ok) {
    return actor;
  }
  return ok({
    schemaId: payload.schemaId,
    body: payload.body,
    statement: payload.statement,
    humanStatement: payload.humanStatement,
    machineStatement: payload.machineStatement,
    origin: payload.origin,
    actor: actor.value,
    changeKind,
    changeReason: reason,
  });
}

function derivedInput(
  parent: StoredRevision,
  ctx: UseCaseContext,
  changeKind: CreateRevisionInput['changeKind'],
  reason: string,
): CreateRevisionInput {
  return {
    schemaId: parent.schemaId,
    body: parent.body,
    statement: parent.statement,
    humanStatement: parent.humanStatement,
    machineStatement: parent.machineStatement,
    origin: parent.origin,
    actor: revisionActorFromStored(parent),
    changeKind,
    changeReason: reason,
  };
}

function payloadValidity(payload: UnitProposalPayload): RevisionPlan['validity'] {
  return {
    validFrom: payload.validFrom ?? null,
    validTo: payload.validTo ?? null,
    precision: payload.precision ?? null,
  };
}

function parentValidity(parent: StoredRevision): RevisionPlan['validity'] {
  return {
    validFrom: parent.validFrom,
    validTo: parent.validTo,
    precision: parent.validFromPrecision,
  };
}

function reasonOf(stored: StoredProposal, fallback: string): string {
  return stored.rationale.trim().length > 0 ? stored.rationale : fallback;
}

async function newUnitFor(
  env: AcceptEnv,
  tx: Tx,
  key: string,
  payload: UnitProposalPayload,
  base: { readonly existingKey: string } | null,
): Promise<Result<KnowledgeUnit, AppError>> {
  const created = createUnit(
    {
      workspaceId: env.ctx.workspaceId,
      key: base === null ? key : base.existingKey,
      flavour: inferFlavour(payload),
      dok: payload.dok,
      confidence: payload.confidence,
      classification: payload.classification,
      halfLife: payload.halfLife,
      scope: payload.scope,
      body: payload.body,
    },
    env.deps.ids,
    env.deps.clock,
  );
  if (!created.ok) {
    return created;
  }
  const unit: KnowledgeUnit =
    base === null ? created.value : Object.freeze({ ...created.value, key });
  await env.units.insertUnit(tx, unit, unitIdentityFromPayload(payload));
  return ok(unit);
}

async function loadUnit(
  env: AcceptEnv,
  tx: Tx,
  unitId: string,
): Promise<Result<KnowledgeUnit, AppError>> {
  const loaded = await env.units.getById(tx, env.ctx.workspaceId, unitId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value === null) {
    return err(appError('not_found', 'target unit not found', { unitId }));
  }
  return ok(loaded.value);
}

function requireLocked(
  target: AcceptWriteTarget,
  unitId: string | null | undefined,
  what: string,
): Result<AcceptLockedUnit, AppError> {
  if (unitId === null || unitId === undefined) {
    return err(
      appError('validation_failed', `${what} is missing`, { reason: 'target_unit_required' }),
    );
  }
  const locked = target.locked.get(unitId);
  if (locked === undefined) {
    return err(appError('invariant_violated', `${what} was not locked by the accept`, { unitId }));
  }
  return ok(locked);
}

function requireAccepted(unit: KnowledgeUnit): Result<void, AppError> {
  if (unit.status !== 'accepted') {
    return err(appError('invariant_violated', 'only accepted units can receive new revisions'));
  }
  return ok(undefined);
}

/**
 * Writes the staged state of one accepted proposal: new revisions that carry the unit state they
 * establish, their evidence, new unit identity rows and relation rows. It never updates an existing
 * unit row, so nothing it writes is visible before the changeset publishes.
 */
export async function applyAcceptedProposal(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const { ctx } = env;
  if (stored.status !== 'open') {
    return err(appError('conflict', 'proposal is not open'));
  }
  if (isMachineActorId(ctx.actor)) {
    return err(appError('forbidden', 'proposal decisions require a human actor'));
  }
  const op = stored.op;
  switch (op) {
    case 'LINK':
      return applyLink(env, tx, stored, target);
    case 'ADD':
    case 'UPDATE':
    case 'DEPRECATE':
    case 'MERGE':
    case 'CORROBORATE':
    case 'SUPERSEDE':
      break;
    case 'NOOP':
    case 'SPLIT':
    case 'MOVE':
    case 'CONTEST':
      return err(
        appError('validation_failed', 'the operation is not supported by exact accept', {
          reason: 'op_not_supported',
          op,
        }),
      );
    default:
      return assertNever(op);
  }
  const parsed = parseUnitPayload(stored.payload);
  if (!parsed.ok) {
    return parsed;
  }
  const payload = parsed.value;
  if (payload.classification === 'restricted') {
    return err(appError('forbidden', 'restricted proposals cannot be accepted'));
  }
  const own = await resolveOwnEvidence(env, tx, payload);
  if (!own.ok) {
    return own;
  }
  switch (op) {
    case 'ADD':
      return applyAdd(env, tx, stored, payload, own.value, target);
    case 'UPDATE':
      return applyUpdate(env, tx, stored, payload, own.value, target);
    case 'CORROBORATE':
      return applyCorroborate(env, tx, stored, own.value, target);
    case 'DEPRECATE':
      return applyDeprecate(env, tx, stored, target);
    case 'MERGE':
      return applyMerge(env, tx, stored, payload, own.value, target);
    case 'SUPERSEDE':
      return applySupersede(env, tx, stored, payload, own.value, target);
    default:
      return err(appError('invariant_violated', 'unreachable proposal operation'));
  }
}

async function applyLink(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const parsed = parseLinkPayload(stored.payload);
  if (!parsed.ok) {
    return parsed;
  }
  const source = requireLocked(target, stored.extras.targetUnitId, 'link source unit');
  if (!source.ok) {
    return source;
  }
  const destination = requireLocked(target, parsed.value.toUnitId, 'link target unit');
  if (!destination.ok) {
    return destination;
  }
  if (source.value.identity.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted relations'));
  }
  await env.units.insertRelation(tx, {
    fromUnitId: source.value.unitId,
    toUnitId: destination.value.unitId,
    relation: parsed.value.relation,
    origin: parsed.value.origin,
    changesetId: target.changesetId,
    validFrom: parsed.value.validFrom ?? null,
    validTo: parsed.value.validTo ?? null,
  });
  return ok({ revisions: [] });
}

async function applyAdd(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  payload: UnitProposalPayload,
  ownEvidence: readonly ResolvedEvidence[],
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const key = stored.targetRef;
  if (key === null) {
    return err(appError('validation_failed', 'an ADD proposal needs a unit key'));
  }
  const input = contentInput(stored.producedBy, payload, 'create', reasonOf(stored, 'created'));
  if (!input.ok) {
    return input;
  }
  let unit: KnowledgeUnit;
  if (target.primary === null) {
    const created = await newUnitFor(env, tx, key, payload, null);
    if (!created.ok) {
      return created;
    }
    unit = created.value;
  } else {
    const existing = await loadUnit(env, tx, target.primary.unitId);
    if (!existing.ok) {
      return existing;
    }
    unit = existing.value;
  }
  if (unit.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted revisions'));
  }
  const view = unitView(unit, target.primary, null);
  const written = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: target.primary },
    {
      unit: view,
      rev: target.rev,
      parent: null,
      input: input.value,
      unitStatus: 'accepted',
      supersededBy: null,
      validity: payloadValidity(payload),
      ownEvidence,
      copyParentEvidence: false,
      guardDepth: true,
    },
    (revision) => transitionUnit(view, 'accepted', { statusRevision: revision }),
  );
  if (!written.ok) {
    return written;
  }
  if (payload.refinesUnitId !== undefined) {
    const refined = requireLocked(target, payload.refinesUnitId, 'refined unit');
    if (!refined.ok) {
      return refined;
    }
    await env.units.insertRelation(tx, {
      fromUnitId: unit.id,
      toUnitId: refined.value.unitId,
      relation: 'refines',
      origin: payload.origin,
      changesetId: target.changesetId,
      validFrom: null,
      validTo: null,
    });
  }
  return ok({ revisions: [written.value.written] });
}

async function applyUpdate(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  payload: UnitProposalPayload,
  ownEvidence: readonly ResolvedEvidence[],
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const locked = requireLocked(target, stored.extras.targetUnitId, 'target unit');
  if (!locked.ok) {
    return locked;
  }
  const loaded = await loadUnit(env, tx, locked.value.unitId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted revisions'));
  }
  const view = unitView(loaded.value, locked.value, loaded.value.supersededBy);
  const accepted = requireAccepted(view);
  if (!accepted.ok) {
    return accepted;
  }
  const parent = await loadParent(env, tx, locked.value);
  if (!parent.ok) {
    return parent;
  }
  const input = contentInput(stored.producedBy, payload, 'edit', reasonOf(stored, 'updated'));
  if (!input.ok) {
    return input;
  }
  const written = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: locked.value },
    {
      unit: view,
      rev: target.rev,
      parent: parent.value,
      input: input.value,
      unitStatus: 'accepted',
      supersededBy: null,
      validity: payloadValidity(payload),
      ownEvidence,
      copyParentEvidence: true,
      guardDepth: true,
    },
    () => ok(undefined),
  );
  if (!written.ok) {
    return written;
  }
  return ok({ revisions: [written.value.written] });
}

async function applyCorroborate(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  ownEvidence: readonly ResolvedEvidence[],
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const locked = requireLocked(target, stored.extras.targetUnitId, 'target unit');
  if (!locked.ok) {
    return locked;
  }
  const loaded = await loadUnit(env, tx, locked.value.unitId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted revisions'));
  }
  const view = unitView(loaded.value, locked.value, loaded.value.supersededBy);
  const accepted = requireAccepted(view);
  if (!accepted.ok) {
    return accepted;
  }
  const parent = await loadParent(env, tx, locked.value);
  if (!parent.ok) {
    return parent;
  }
  if (parent.value === null) {
    return err(appError('invariant_violated', 'the corroborated unit has no visible revision'));
  }
  const written = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: locked.value },
    {
      unit: view,
      rev: target.rev,
      parent: parent.value,
      input: derivedInput(parent.value, env.ctx, 'edit', reasonOf(stored, 'corroborated')),
      unitStatus: 'accepted',
      supersededBy: null,
      validity: parentValidity(parent.value),
      ownEvidence,
      copyParentEvidence: true,
      guardDepth: false,
    },
    () => ok(undefined),
  );
  if (!written.ok) {
    return written;
  }
  return ok({ revisions: [written.value.written] });
}

async function applyDeprecate(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const locked = requireLocked(target, stored.extras.targetUnitId, 'target unit');
  if (!locked.ok) {
    return locked;
  }
  const loaded = await loadUnit(env, tx, locked.value.unitId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted revisions'));
  }
  const view = unitView(loaded.value, locked.value, loaded.value.supersededBy);
  const parent = await loadParent(env, tx, locked.value);
  if (!parent.ok) {
    return parent;
  }
  if (parent.value === null) {
    return err(appError('invariant_violated', 'the deprecated unit has no visible revision'));
  }
  const written = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: locked.value },
    {
      unit: view,
      rev: target.rev,
      parent: parent.value,
      input: derivedInput(parent.value, env.ctx, 'deprecate', reasonOf(stored, 'deprecated')),
      unitStatus: 'deprecated',
      supersededBy: null,
      validity: parentValidity(parent.value),
      ownEvidence: [],
      copyParentEvidence: true,
      guardDepth: false,
    },
    (revision) => deprecate(view, revision),
  );
  if (!written.ok) {
    return written;
  }
  return ok({ revisions: [written.value.written] });
}

async function applyMerge(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  payload: UnitProposalPayload,
  ownEvidence: readonly ResolvedEvidence[],
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const locked = requireLocked(target, stored.extras.targetUnitId, 'surviving unit');
  if (!locked.ok) {
    return locked;
  }
  const loaded = await loadUnit(env, tx, locked.value.unitId);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot receive accepted revisions'));
  }
  const survivorView = unitView(loaded.value, locked.value, loaded.value.supersededBy);
  const accepted = requireAccepted(survivorView);
  if (!accepted.ok) {
    return accepted;
  }
  const survivorParent = await loadParent(env, tx, locked.value);
  if (!survivorParent.ok) {
    return survivorParent;
  }
  const input = contentInput(stored.producedBy, payload, 'merge', reasonOf(stored, 'merged'));
  if (!input.ok) {
    return input;
  }
  const survivor = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: locked.value },
    {
      unit: survivorView,
      rev: target.rev,
      parent: survivorParent.value,
      input: input.value,
      unitStatus: 'accepted',
      supersededBy: null,
      validity: payloadValidity(payload),
      ownEvidence,
      copyParentEvidence: true,
      guardDepth: true,
    },
    () => ok(undefined),
  );
  if (!survivor.ok) {
    return survivor;
  }
  const successor: KnowledgeUnit = Object.freeze({
    ...survivorView,
    status: 'accepted',
    currentRevisionId: survivor.value.revision.id,
  });
  const revisions: WrittenRevision[] = [survivor.value.written];
  for (const awayKey of payload.mergeAwayKeys ?? []) {
    const away = await env.units.getByKey(tx, env.ctx.workspaceId, awayKey);
    if (!away.ok) {
      return away;
    }
    if (away.value === null) {
      return err(appError('not_found', `merge-away unit not found: ${awayKey}`));
    }
    const awayLocked = requireLocked(target, away.value.id, 'merge-away unit');
    if (!awayLocked.ok) {
      return awayLocked;
    }
    if (away.value.classification === 'restricted') {
      return err(appError('forbidden', 'restricted units cannot be merged'));
    }
    const awayParent = await loadParent(env, tx, awayLocked.value);
    if (!awayParent.ok) {
      return awayParent;
    }
    if (awayParent.value === null) {
      return err(
        appError('invariant_violated', `merge-away unit has no current revision: ${awayKey}`),
      );
    }
    const awayView = unitView(away.value, awayLocked.value, away.value.supersededBy);
    const superseded = await writeRevision(
      env,
      tx,
      { changesetId: target.changesetId, lockedUnit: awayLocked.value },
      {
        unit: awayView,
        rev: awayLocked.value.maxRev + 1,
        parent: awayParent.value,
        input: derivedInput(
          awayParent.value,
          env.ctx,
          'supersede',
          `merged into ${survivorView.key}`,
        ),
        unitStatus: 'superseded',
        supersededBy: survivorView.id,
        validity: parentValidity(awayParent.value),
        ownEvidence: [],
        copyParentEvidence: true,
        guardDepth: false,
      },
      (revision) => supersede(awayView, successor, revision),
    );
    if (!superseded.ok) {
      return superseded;
    }
    revisions.push(superseded.value.written);
  }
  return ok({ revisions });
}

async function applySupersede(
  env: AcceptEnv,
  tx: Tx,
  stored: StoredProposal,
  payload: UnitProposalPayload,
  ownEvidence: readonly ResolvedEvidence[],
  target: AcceptWriteTarget,
): Promise<Result<AcceptedWrite, AppError>> {
  const key = stored.targetRef;
  if (key === null) {
    return err(appError('validation_failed', 'a SUPERSEDE proposal needs the key of the new unit'));
  }
  const incumbentLocked = requireLocked(target, payload.supersedesUnitId, 'incumbent unit');
  if (!incumbentLocked.ok) {
    return incumbentLocked;
  }
  const incumbent = await loadUnit(env, tx, incumbentLocked.value.unitId);
  if (!incumbent.ok) {
    return incumbent;
  }
  if (incumbent.value.classification === 'restricted') {
    return err(appError('forbidden', 'restricted units cannot be superseded'));
  }
  const incumbentParent = await loadParent(env, tx, incumbentLocked.value);
  if (!incumbentParent.ok) {
    return incumbentParent;
  }
  if (incumbentParent.value === null) {
    return err(appError('invariant_violated', 'the superseded unit has no visible revision'));
  }
  const input = contentInput(stored.producedBy, payload, 'create', reasonOf(stored, 'superseding'));
  if (!input.ok) {
    return input;
  }
  let unit: KnowledgeUnit;
  if (target.primary === null) {
    const created = await newUnitFor(env, tx, key, payload, { existingKey: incumbent.value.key });
    if (!created.ok) {
      return created;
    }
    unit = created.value;
  } else {
    const existing = await loadUnit(env, tx, target.primary.unitId);
    if (!existing.ok) {
      return existing;
    }
    unit = existing.value;
  }
  const newView = unitView(unit, target.primary, null);
  const first = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: target.primary },
    {
      unit: newView,
      rev: target.rev,
      parent: null,
      input: input.value,
      unitStatus: 'accepted',
      supersededBy: null,
      validity: payloadValidity(payload),
      ownEvidence,
      copyParentEvidence: false,
      guardDepth: true,
    },
    (revision) => transitionUnit(newView, 'accepted', { statusRevision: revision }),
  );
  if (!first.ok) {
    return first;
  }
  const successor: KnowledgeUnit = Object.freeze({
    ...newView,
    status: 'accepted',
    currentRevisionId: first.value.revision.id,
  });
  const incumbentView = unitView(
    incumbent.value,
    incumbentLocked.value,
    incumbent.value.supersededBy,
  );
  const replaced = await writeRevision(
    env,
    tx,
    { changesetId: target.changesetId, lockedUnit: incumbentLocked.value },
    {
      unit: incumbentView,
      rev: incumbentLocked.value.maxRev + 1,
      parent: incumbentParent.value,
      input: derivedInput(incumbentParent.value, env.ctx, 'supersede', `superseded by ${unit.key}`),
      unitStatus: 'superseded',
      supersededBy: unit.id,
      validity: parentValidity(incumbentParent.value),
      ownEvidence: [],
      copyParentEvidence: true,
      guardDepth: false,
    },
    (revision) => supersede(incumbentView, successor, revision),
  );
  if (!replaced.ok) {
    return replaced;
  }
  return ok({ revisions: [first.value.written, replaced.value.written] });
}

export function assertProposalDecision(decision: ProposalDecision): void {
  switch (decision.kind) {
    case 'accept':
    case 'edit':
    case 'merge':
    case 'reject':
      return;
    default:
      assertNever(decision);
  }
}
