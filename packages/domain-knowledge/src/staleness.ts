// SPDX-License-Identifier: Apache-2.0
// Half-life staleness and curation cadence scheduling.

import { addDays, assertNever, isBefore, parseIso } from '@ambrosio/kernel';
import type { Iso8601 } from '@ambrosio/kernel';

import type { KnowledgeUnit } from './unit';

export type StalenessRevision = {
  readonly observedAt: Iso8601;
};

export type ReVerificationProposalRequest = {
  readonly kind: 're-verification';
  readonly unitId: string;
  readonly unitKey: string;
  readonly overdueDays: number;
};

export const CURATION_JOBS = [
  'code-pointer-verification',
  'staleness-review',
  'contradiction-scan',
  'duplicates-and-merges',
  'condensation',
  'orphans-and-gaps',
  'deprecation',
] as const;
export type CurationJob = (typeof CURATION_JOBS)[number];

export type CurationCadence = 'daily' | 'weekly' | 'monthly';

export const CURATION_CADENCES: Readonly<Record<CurationJob, CurationCadence>> = {
  'code-pointer-verification': 'daily',
  'staleness-review': 'weekly',
  'contradiction-scan': 'weekly',
  'duplicates-and-merges': 'weekly',
  condensation: 'monthly',
  'orphans-and-gaps': 'weekly',
  deprecation: 'weekly',
};

function cadenceDays(cadence: CurationCadence): number {
  switch (cadence) {
    case 'daily':
      return 1;
    case 'weekly':
      return 7;
    case 'monthly':
      return 30;
    default:
      assertNever(cadence);
  }
}

function verificationAnchor(unit: KnowledgeUnit, revision: StalenessRevision | null): Date | null {
  if (unit.lastVerifiedAt !== null) {
    const parsed = parseIso(unit.lastVerifiedAt);
    return parsed.ok ? parsed.value : null;
  }
  if (revision !== null) {
    const parsed = parseIso(revision.observedAt);
    return parsed.ok ? parsed.value : null;
  }
  return null;
}

function daysBetween(start: Date, end: Date): number {
  return Math.trunc((end.getTime() - start.getTime()) / 86_400_000);
}

/**
 * True when the unit is past its effective half-life or validity window at {@code now}.
 * The half-life already includes the activity factor; null means the flavour never goes stale.
 */
export function isStale(
  unit: KnowledgeUnit,
  halfLifeDays: number | null,
  now: Date,
  revision: StalenessRevision | null = null,
): boolean {
  if (unit.validTo !== null) {
    const validTo = parseIso(unit.validTo);
    if (validTo.ok && isBefore(validTo.value, now)) {
      return true;
    }
  }

  if (halfLifeDays === null) {
    return false;
  }

  const anchor = verificationAnchor(unit, revision);
  if (anchor === null) {
    return true;
  }

  const staleAfter = addDays(anchor, halfLifeDays);
  return !isBefore(now, staleAfter);
}

export function overdueDays(
  unit: KnowledgeUnit,
  halfLifeDays: number | null,
  now: Date,
  revision: StalenessRevision | null = null,
): number {
  if (halfLifeDays === null) {
    return 0;
  }
  const anchor = verificationAnchor(unit, revision);
  if (anchor === null) {
    return halfLifeDays;
  }
  const staleAfter = addDays(anchor, halfLifeDays);
  if (isBefore(now, staleAfter)) {
    return 0;
  }
  return daysBetween(staleAfter, now);
}

/**
 * Lists accepted stale units as re-verification proposal requests without mutating input.
 * Effective half-lives are keyed by unit id; units without an entry are skipped.
 */
export function staleUnitsForReview(
  units: readonly KnowledgeUnit[],
  halfLifeDaysByUnitId: ReadonlyMap<string, number | null>,
  now: Date,
  revisions: ReadonlyMap<string, StalenessRevision> = new Map(),
): readonly ReVerificationProposalRequest[] {
  const proposals: ReVerificationProposalRequest[] = [];

  for (const unit of units) {
    if (unit.status !== 'accepted') {
      continue;
    }
    const halfLifeDays = halfLifeDaysByUnitId.get(unit.id);
    if (halfLifeDays === undefined) {
      continue;
    }
    const revision = revisions.get(unit.id) ?? null;
    if (!isStale(unit, halfLifeDays, now, revision)) {
      continue;
    }
    proposals.push({
      kind: 're-verification',
      unitId: unit.id,
      unitKey: unit.key,
      overdueDays: overdueDays(unit, halfLifeDays, now, revision),
    });
  }

  return proposals.sort((left, right) => {
    if (right.overdueDays !== left.overdueDays) {
      return right.overdueDays - left.overdueDays;
    }
    return left.unitKey.localeCompare(right.unitKey);
  });
}

/** True when a scheduled curation job is due; on-demand jobs still honor the weekly floor. */
export function isCurationDue(job: CurationJob, lastRunAt: Date | null, now: Date): boolean {
  if (lastRunAt === null) {
    return true;
  }
  const cadence = CURATION_CADENCES[job];
  const nextRun = addDays(lastRunAt, cadenceDays(cadence));
  return !isBefore(now, nextRun);
}

/** Applies flavour half-life decay to a weight; immutable flavours pass a null half-life. */
export function decayWeight(
  weight: number,
  lastVerifiedAt: Iso8601,
  now: Date,
  halfLifeDays: number | null,
): number {
  if (halfLifeDays === null) {
    return weight;
  }
  if (!(halfLifeDays > 0)) {
    return 0;
  }
  const parsed = parseIso(lastVerifiedAt);
  if (!parsed.ok) {
    return 0;
  }
  const ageDays = (now.getTime() - parsed.value.getTime()) / 86_400_000;
  if (ageDays <= 0) {
    return weight;
  }
  return weight * 0.5 ** (ageDays / halfLifeDays);
}
