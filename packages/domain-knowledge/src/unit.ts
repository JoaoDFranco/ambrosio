// SPDX-License-Identifier: Apache-2.0
// Knowledge unit domain model and creation validation.

import {
  appError,
  assertNever,
  err,
  isBefore,
  ok,
  parseIso,
  toIso,
  type AppError,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  CLASSIFICATIONS,
  CONFIDENCES,
  HALF_LIFE_CLASSES,
  REFERENCE_KINDS,
  type HalfLifeClass,
  type KnowledgeUnitScope,
} from '@ambrosio/schemas';

export const UNIT_STATUSES = [
  'proposed',
  'accepted',
  'deprecated',
  'superseded',
  'rejected',
] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export { CLASSIFICATIONS, CONFIDENCES };
export type Confidence = (typeof CONFIDENCES)[number];
export type Classification = (typeof CLASSIFICATIONS)[number];

export const HALF_LIVES = HALF_LIFE_CLASSES;
export type HalfLife = HalfLifeClass;

export const DOK_LEVELS = [1, 2, 3, 4] as const;
export type DokLevel = (typeof DOK_LEVELS)[number];

export type KnowledgeUnit = {
  readonly id: string;
  readonly workspaceId: string;
  readonly key: string;
  readonly flavour: string;
  readonly status: UnitStatus;
  readonly currentRevisionId: string | null;
  readonly dok: DokLevel | null;
  readonly confidence: Confidence;
  readonly humanConfirmed: boolean;
  readonly classification: Classification;
  readonly halfLife: HalfLife;
  readonly scope: KnowledgeUnitScope;
  readonly validFrom: Iso8601 | null;
  readonly validTo: Iso8601 | null;
  readonly lastVerifiedAt: Iso8601 | null;
  readonly supersededBy: string | null;
  readonly createdAt: Iso8601;
  readonly updatedAt: Iso8601;
};

export type CreateUnitInput = {
  readonly workspaceId: string;
  readonly key: string;
  readonly flavour: string;
  readonly dok: DokLevel | null;
  readonly confidence: Confidence;
  readonly classification: Classification;
  readonly halfLife: HalfLife;
  readonly scope: KnowledgeUnitScope;
  readonly validFrom?: Iso8601 | null;
  readonly validTo?: Iso8601 | null;
  readonly lastVerifiedAt?: Iso8601 | null;
  readonly body: Record<string, unknown>;
  readonly kind?: string;
};

const KEY_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const REFERENCE_KIND_SET: ReadonlySet<string> = new Set(REFERENCE_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function carriesSkillFrontmatter(body: Record<string, unknown>): boolean {
  return (
    typeof body.name === 'string' &&
    typeof body.description === 'string' &&
    typeof body.instructions === 'string'
  );
}

function carriesBagReferencePayload(input: CreateUnitInput): boolean {
  if (input.kind === 'reference') {
    return true;
  }
  const body = input.body;
  if (!isRecord(body)) {
    return false;
  }
  if (typeof body.key === 'string' && body.key.includes('/ref/')) {
    return true;
  }
  if (Array.isArray(body.pointers) && typeof body.kind === 'string') {
    return REFERENCE_KIND_SET.has(body.kind);
  }
  if (Array.isArray(body.agents) && typeof body.weight === 'number') {
    return true;
  }
  return false;
}

function carriesSkillOrMethodPayload(input: CreateUnitInput): boolean {
  if (input.kind === 'skill' || input.kind === 'reference') {
    return true;
  }
  return carriesSkillFrontmatter(input.body);
}

function validateDok(flavour: string, dok: DokLevel | null): boolean {
  if (flavour === 'question') {
    return dok === null;
  }
  return dok !== null && dok >= 1 && dok <= 4;
}

function validateValidityWindow(
  validFrom: Iso8601 | null | undefined,
  validTo: Iso8601 | null | undefined,
): Result<{ validFrom: Iso8601 | null; validTo: Iso8601 | null }, AppError> {
  const from = validFrom ?? null;
  const to = validTo ?? null;
  if (from !== null && to !== null) {
    const fromDate = parseIso(from);
    const toDate = parseIso(to);
    if (!fromDate.ok || !toDate.ok) {
      return err(appError('validation_failed', 'validity window timestamps are invalid'));
    }
    if (isBefore(toDate.value, fromDate.value)) {
      return err(appError('validation_failed', 'validTo must not be earlier than validFrom'));
    }
  }
  return ok({ validFrom: from, validTo: to });
}

/** Creates a proposed knowledge unit after domain validation. */
export function createUnit(
  input: CreateUnitInput,
  ids: IdGenerator,
  clock: Clock,
): Result<KnowledgeUnit, AppError> {
  const trimmedKey = input.key.trim();
  if (trimmedKey.length === 0) {
    return err(appError('validation_failed', 'unit key must not be empty'));
  }
  if (!KEY_PATTERN.test(trimmedKey)) {
    return err(appError('validation_failed', 'unit key must match the namespaced key pattern'));
  }
  if (input.classification === 'restricted') {
    return err(appError('validation_failed', 'restricted classification is not allowed'));
  }
  if (!validateDok(input.flavour, input.dok)) {
    return err(appError('validation_failed', 'dok level does not match the unit flavour'));
  }
  if (input.dok !== null && (input.dok < 1 || input.dok > 4)) {
    return err(appError('validation_failed', 'dok must be between 1 and 4'));
  }
  if (carriesSkillOrMethodPayload(input)) {
    return err(
      appError('validation_failed', 'agent method payloads cannot become knowledge units'),
    );
  }
  if (carriesBagReferencePayload(input)) {
    return err(
      appError('validation_failed', 'knowledge bag references cannot be promoted into units'),
    );
  }
  const windowResult = validateValidityWindow(input.validFrom, input.validTo);
  if (!windowResult.ok) {
    return windowResult;
  }
  const now = toIso(clock.now());
  return ok(
    Object.freeze({
      id: ids.next(),
      workspaceId: input.workspaceId,
      key: trimmedKey,
      flavour: input.flavour,
      status: 'proposed' as const,
      currentRevisionId: null,
      dok: input.dok,
      confidence: input.confidence,
      humanConfirmed: false,
      classification: input.classification,
      halfLife: input.halfLife,
      scope: input.scope,
      validFrom: windowResult.value.validFrom,
      validTo: windowResult.value.validTo,
      lastVerifiedAt: input.lastVerifiedAt ?? null,
      supersededBy: null,
      createdAt: now,
      updatedAt: now,
    }),
  );
}

export function isUnitStatus(value: string): value is UnitStatus {
  return (UNIT_STATUSES as readonly string[]).includes(value);
}

export function assertUnitStatus(value: UnitStatus): void {
  switch (value) {
    case 'proposed':
    case 'accepted':
    case 'deprecated':
    case 'superseded':
    case 'rejected':
      return;
    default:
      assertNever(value);
  }
}

export type { HalfLifeClass, KnowledgeUnitScope };
