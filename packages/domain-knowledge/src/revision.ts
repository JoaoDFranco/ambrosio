// SPDX-License-Identifier: Apache-2.0
// Revision history, evidence validation, and human review decisions.

import {
  appError,
  assertNever,
  err,
  ok,
  toIso,
  type AppError,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { EVIDENCE_STANCES, type EvidenceStance } from '@ambrosio/schemas';

import type { DokLevel, KnowledgeUnit } from './unit';

export const REVISION_ORIGINS = ['human', 'machine', 'mixed'] as const;
export type RevisionOrigin = (typeof REVISION_ORIGINS)[number];

export const CHANGE_KINDS = [
  'create',
  'edit',
  'merge',
  'split',
  'deprecate',
  'supersede',
  'restore',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export const REVIEW_STATUSES = ['proposed', 'accepted', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export type RevisionActor =
  | { readonly kind: 'human'; readonly userId: string }
  | {
      readonly kind: 'machine';
      readonly runId: string;
      readonly blueprintVersion: string;
      readonly model: string;
    };

export type KuRevision = {
  readonly id: string;
  readonly unitId: string;
  readonly rev: number;
  readonly schemaId: string;
  readonly body: Record<string, unknown>;
  readonly statement: string;
  readonly humanStatement: string | null;
  readonly machineStatement: string | null;
  readonly origin: RevisionOrigin;
  readonly actor: string;
  readonly runId: string | null;
  readonly blueprintVersion: string | null;
  readonly model: string | null;
  readonly changeKind: ChangeKind;
  readonly changeReason: string;
  readonly parentRevId: string | null;
  readonly reviewStatus: ReviewStatus;
  readonly reviewedBy: string | null;
  readonly reviewedAt: Iso8601 | null;
  readonly createdAt: Iso8601;
};

export type CreateRevisionInput = {
  readonly schemaId: string;
  readonly body: Record<string, unknown>;
  readonly statement: string;
  readonly humanStatement?: string | null;
  readonly machineStatement?: string | null;
  readonly origin: RevisionOrigin;
  readonly actor: RevisionActor;
  readonly changeKind: ChangeKind;
  readonly changeReason: string;
};

export type EvidenceLocatorSection = { readonly section: string };
export type EvidenceLocatorPage = { readonly page: number };
export type EvidenceLocatorPath = {
  readonly path: string;
  readonly commit: string;
  readonly startLine: number;
  readonly endLine: number;
};
export type EvidenceLocator = EvidenceLocatorSection | EvidenceLocatorPage | EvidenceLocatorPath;

export type KuEvidence = {
  readonly id: string;
  readonly revisionId: string;
  readonly sourceId: string;
  readonly locator: EvidenceLocator;
  readonly quote: string | null;
  readonly stance: EvidenceStance;
};

export type EvidenceInput = {
  readonly sourceId: string;
  readonly locator: unknown;
  readonly quote?: string | null;
  readonly stance: EvidenceStance;
};

export type RevisionDecision = {
  readonly decidedBy: string;
  readonly decidedAt: Iso8601;
};

function formatActor(actor: RevisionActor): {
  actor: string;
  runId: string | null;
  blueprintVersion: string | null;
  model: string | null;
} {
  switch (actor.kind) {
    case 'human':
      return { actor: actor.userId, runId: null, blueprintVersion: null, model: null };
    case 'machine':
      return {
        actor: `run:${actor.runId}`,
        runId: actor.runId,
        blueprintVersion: actor.blueprintVersion,
        model: actor.model,
      };
    default:
      assertNever(actor);
  }
}

function parseLocator(raw: unknown): Result<EvidenceLocator, AppError> {
  if (!isRecord(raw)) {
    return err(appError('validation_failed', 'evidence locator must be an object'));
  }
  const keys = Object.keys(raw);
  if (keys.length === 1 && keys[0] === 'section' && typeof raw.section === 'string') {
    return ok({ section: raw.section });
  }
  if (keys.length === 1 && keys[0] === 'page' && typeof raw.page === 'number') {
    if (!Number.isInteger(raw.page) || raw.page < 1) {
      return err(appError('validation_failed', 'page locator must be a positive integer'));
    }
    return ok({ page: raw.page });
  }
  if (
    keys.length === 4 &&
    typeof raw.path === 'string' &&
    typeof raw.commit === 'string' &&
    typeof raw.startLine === 'number' &&
    typeof raw.endLine === 'number'
  ) {
    if (
      !Number.isInteger(raw.startLine) ||
      !Number.isInteger(raw.endLine) ||
      raw.startLine < 1 ||
      raw.endLine < raw.startLine
    ) {
      return err(appError('validation_failed', 'path locator line range is invalid'));
    }
    return ok({
      path: raw.path,
      commit: raw.commit,
      startLine: raw.startLine,
      endLine: raw.endLine,
    });
  }
  return err(appError('validation_failed', 'evidence locator shape is not supported'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOriginTracks(
  input: CreateRevisionInput,
): Result<{ humanStatement: string | null; machineStatement: string | null }, AppError> {
  const humanStatement = input.humanStatement ?? null;
  const machineStatement = input.machineStatement ?? null;
  switch (input.origin) {
    case 'human':
      if (input.actor.kind !== 'human') {
        return err(appError('validation_failed', 'human origin requires a human actor'));
      }
      if (machineStatement !== null) {
        return err(appError('validation_failed', 'human origin cannot carry machine text'));
      }
      if (humanStatement === null) {
        return err(appError('validation_failed', 'human origin requires human statement text'));
      }
      if (input.statement !== humanStatement) {
        return err(appError('validation_failed', 'statement must match the human track'));
      }
      return ok({ humanStatement, machineStatement });
    case 'machine':
      if (input.actor.kind !== 'machine') {
        return err(appError('validation_failed', 'machine origin requires a machine actor'));
      }
      if (humanStatement !== null) {
        return err(
          appError('validation_failed', 'machine origin cannot carry human statement text'),
        );
      }
      if (machineStatement === null) {
        return err(appError('validation_failed', 'machine origin requires machine statement text'));
      }
      if (input.statement !== machineStatement) {
        return err(appError('validation_failed', 'statement must match the machine track'));
      }
      return ok({ humanStatement, machineStatement });
    case 'mixed':
      if (humanStatement === null || machineStatement === null) {
        return err(appError('validation_failed', 'mixed origin requires both statement tracks'));
      }
      if (input.statement !== humanStatement && input.statement !== machineStatement) {
        return err(appError('validation_failed', 'statement must match one of the tracks'));
      }
      return ok({ humanStatement, machineStatement });
    default:
      return assertNever(input.origin);
  }
}

/** Validates evidence locator shape and stance. */
export function validateEvidence(
  input: EvidenceInput,
): Result<Omit<KuEvidence, 'id' | 'revisionId'>, AppError> {
  if (!(EVIDENCE_STANCES as readonly string[]).includes(input.stance)) {
    return err(appError('validation_failed', 'evidence stance is not supported'));
  }
  const locatorResult = parseLocator(input.locator);
  if (!locatorResult.ok) {
    return locatorResult;
  }
  if (typeof input.sourceId !== 'string' || input.sourceId.trim().length === 0) {
    return err(appError('validation_failed', 'evidence source id is required'));
  }
  return ok({
    sourceId: input.sourceId,
    locator: locatorResult.value,
    quote: input.quote ?? null,
    stance: input.stance,
  });
}

/**
 * Explicit position of a revision that does not directly follow the unit's current one. A
 * staged or blocked revision may already hold the numbers in between, so the caller supplies the
 * next free number and the revision visible at staging time as parent.
 */
export type RevisionPosition = {
  readonly rev: number;
  readonly parentRevisionId: string | null;
};

function resolvePosition(
  unit: KnowledgeUnit,
  previous: KuRevision | null,
  position: RevisionPosition | undefined,
): Result<{ readonly rev: number; readonly parentRevId: string | null }, AppError> {
  if (position === undefined) {
    if (previous === null && unit.currentRevisionId !== null) {
      return err(appError('validation_failed', 'unit already has revisions; pass the current one'));
    }
    if (previous !== null) {
      if (previous.unitId !== unit.id) {
        return err(appError('validation_failed', 'previous revision belongs to another unit'));
      }
      if (unit.currentRevisionId !== null && previous.id !== unit.currentRevisionId) {
        return err(appError('validation_failed', 'previous revision is not the current revision'));
      }
    }
    return ok({
      rev: previous === null ? 1 : previous.rev + 1,
      parentRevId: previous === null ? null : previous.id,
    });
  }
  if (!Number.isInteger(position.rev) || position.rev < 1) {
    return err(appError('validation_failed', 'revision number must be a positive integer'));
  }
  if (previous === null) {
    if (position.parentRevisionId !== null) {
      return err(appError('validation_failed', 'a revision without a predecessor has no parent'));
    }
    return ok({ rev: position.rev, parentRevId: null });
  }
  if (previous.unitId !== unit.id) {
    return err(appError('validation_failed', 'previous revision belongs to another unit'));
  }
  if (position.parentRevisionId !== previous.id) {
    return err(appError('validation_failed', 'parent revision must be the previous revision'));
  }
  if (position.rev <= previous.rev) {
    return err(
      appError('validation_failed', 'revision number must exceed the previous revision number'),
    );
  }
  return ok({ rev: position.rev, parentRevId: previous.id });
}

/**
 * Appends the next revision. Without `position`, `previous` must be the unit current revision when
 * present and the number is `previous.rev + 1`. With `position`, `previous` only needs to be a
 * published revision of the unit and the caller names the number and the parent.
 */
export function createRevision(
  unit: KnowledgeUnit,
  input: CreateRevisionInput,
  previous: KuRevision | null,
  ids: IdGenerator,
  clock: Clock,
  position?: RevisionPosition,
): Result<KuRevision, AppError> {
  if (input.changeReason.trim().length === 0) {
    return err(appError('validation_failed', 'change reason must not be empty'));
  }
  const placed = resolvePosition(unit, previous, position);
  if (!placed.ok) {
    return placed;
  }
  const tracksResult = validateOriginTracks(input);
  if (!tracksResult.ok) {
    return tracksResult;
  }
  const formatted = formatActor(input.actor);
  const now = toIso(clock.now());
  return ok(
    Object.freeze({
      id: ids.next(),
      unitId: unit.id,
      rev: placed.value.rev,
      schemaId: input.schemaId,
      body: input.body,
      statement: input.statement,
      humanStatement: tracksResult.value.humanStatement,
      machineStatement: tracksResult.value.machineStatement,
      origin: input.origin,
      actor: formatted.actor,
      runId: formatted.runId,
      blueprintVersion: formatted.blueprintVersion,
      model: formatted.model,
      changeKind: input.changeKind,
      changeReason: input.changeReason,
      parentRevId: placed.value.parentRevId,
      reviewStatus: 'proposed' as const,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
    }),
  );
}

const MACHINE_ACTOR_PREFIXES = ['run:', 'job:'] as const;

export function isHumanActor(actor: string): boolean {
  const trimmed = actor.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  for (const prefix of MACHINE_ACTOR_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return false;
    }
  }
  if (trimmed.includes(':')) {
    return false;
  }
  return true;
}

function revisionEvidenceForAcceptance(
  revision: KuRevision,
  evidence: readonly KuEvidence[],
): readonly KuEvidence[] {
  return evidence.filter(
    (entry) => entry.revisionId === revision.id && entry.stance === 'supports',
  );
}

function hasEvidenceOrHumanAuthorship(
  revision: KuRevision,
  evidence: readonly KuEvidence[],
): boolean {
  const linked = revisionEvidenceForAcceptance(revision, evidence);
  if (linked.length > 0) {
    return true;
  }
  return revision.origin === 'human' && isHumanActor(revision.actor);
}

function dokRequiresHumanCanonical(dok: DokLevel | null): dok is DokLevel {
  return dok === 3 || dok === 4;
}

export const CONTENT_CHANGE_KINDS: readonly ChangeKind[] = ['create', 'edit', 'merge', 'split'];

function changeKindFitsStatus(unit: KnowledgeUnit, kind: ChangeKind): Result<void, AppError> {
  switch (unit.status) {
    case 'proposed':
      return CONTENT_CHANGE_KINDS.includes(kind)
        ? ok(undefined)
        : err(appError('invariant_violated', 'proposed units accept content revisions only'));
    case 'accepted':
      return kind === 'restore'
        ? err(appError('invariant_violated', 'accepted units cannot take a restore revision'))
        : ok(undefined);
    case 'deprecated':
    case 'superseded':
      return kind === 'restore'
        ? ok(undefined)
        : err(appError('invariant_violated', 'deprecated or superseded units accept restore only'));
    case 'rejected':
      return err(appError('invariant_violated', 'rejected units cannot accept revisions'));
    default:
      return assertNever(unit.status);
  }
}

/** Accepts a proposed revision after invariant checks and a human decision. */
export function acceptRevision(
  revision: KuRevision,
  unit: KnowledgeUnit,
  decision: RevisionDecision,
  evidence: readonly KuEvidence[],
): Result<KuRevision, AppError> {
  if (revision.unitId !== unit.id) {
    return err(appError('invariant_violated', 'revision does not belong to this unit'));
  }
  if (unit.status === 'rejected') {
    return err(appError('invariant_violated', 'rejected units cannot accept revisions'));
  }
  if (revision.reviewStatus !== 'proposed') {
    return err(appError('invariant_violated', 'only proposed revisions can be accepted'));
  }
  const kindCheck = changeKindFitsStatus(unit, revision.changeKind);
  if (!kindCheck.ok) {
    return kindCheck;
  }
  if (!hasEvidenceOrHumanAuthorship(revision, evidence)) {
    return err(
      appError('invariant_violated', 'accepted revisions require evidence or human authorship'),
    );
  }
  if (revision.origin === 'machine' || revision.origin === 'mixed') {
    if (!isHumanActor(decision.decidedBy)) {
      return err(appError('forbidden', 'machine revisions require a human decision'));
    }
  }
  if (dokRequiresHumanCanonical(unit.dok)) {
    if (revision.origin === 'machine') {
      return err(
        appError(
          'invariant_violated',
          'machine origin cannot become canonical at depth levels three and four',
        ),
      );
    }
    if (revision.humanStatement === null || revision.statement !== revision.humanStatement) {
      return err(
        appError(
          'invariant_violated',
          'depth levels three and four require human-authored canonical text',
        ),
      );
    }
  }
  if (!isHumanActor(decision.decidedBy)) {
    return err(appError('forbidden', 'acceptance requires a human decider'));
  }
  return ok(
    Object.freeze({
      ...revision,
      reviewStatus: 'accepted' as const,
      reviewedBy: decision.decidedBy,
      reviewedAt: decision.decidedAt,
    }),
  );
}

/** Rejects a proposed revision with an explicit human decision. */
export function rejectRevision(
  revision: KuRevision,
  decision: RevisionDecision,
): Result<KuRevision, AppError> {
  if (revision.reviewStatus !== 'proposed') {
    return err(appError('invariant_violated', 'only proposed revisions can be rejected'));
  }
  if (!isHumanActor(decision.decidedBy)) {
    return err(appError('forbidden', 'rejection requires a human decider'));
  }
  return ok(
    Object.freeze({
      ...revision,
      reviewStatus: 'rejected' as const,
      reviewedBy: decision.decidedBy,
      reviewedAt: decision.decidedAt,
    }),
  );
}

/** Reports which track supplied the accepted canonical statement. */
export function canonicalOrigin(revision: KuRevision): 'human' | 'machine' | null {
  if (revision.reviewStatus !== 'accepted') {
    return null;
  }
  if (revision.humanStatement !== null && revision.statement === revision.humanStatement) {
    return 'human';
  }
  if (revision.machineStatement !== null && revision.statement === revision.machineStatement) {
    return 'machine';
  }
  switch (revision.origin) {
    case 'human':
      return 'human';
    case 'machine':
      return 'machine';
    case 'mixed':
      return revision.humanStatement !== null ? 'human' : 'machine';
    default:
      return assertNever(revision.origin);
  }
}

/** True when the unit remains machine-canonical and no human has confirmed it. */
export function isMachineUnconfirmed(
  unit: KnowledgeUnit,
  acceptedRevision: KuRevision | null,
): boolean {
  if (unit.humanConfirmed) {
    return false;
  }
  if (acceptedRevision === null) {
    return false;
  }
  return canonicalOrigin(acceptedRevision) === 'machine';
}

export type { EvidenceStance };
