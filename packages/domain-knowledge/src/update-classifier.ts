// SPDX-License-Identifier: Apache-2.0
// Classifies a candidate assertion against its neighbours. Recency never settles a conflict:
// only a strict ordering on a declared field supersedes, everything else is contested.

import type { AllenRelation, OrderingField, TimePrecision } from '@ambrosio/schemas';

import { expandPrecision } from './flavour-v2-rules';

export const UPDATE_CLASSES = [
  'ADD',
  'DUPLICATE',
  'CORROBORATE',
  'SUPERSEDE',
  'CONTEST',
  'UPDATE',
  'NOOP',
] as const;
export type UpdateClass = (typeof UPDATE_CLASSES)[number];

export type OrderingValue = { readonly field: OrderingField; readonly value: string };

export type Neighbour = {
  readonly unitId: string;
  readonly rev: number;
  readonly assertion: string;
  readonly value: string | null;
  readonly originKeys: readonly string[];
  readonly scope: string;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly ordering: OrderingValue | null;
  readonly lockedT1: boolean;
};

export type Candidate = {
  readonly assertion: string;
  readonly value: string | null;
  readonly originKey: string;
  readonly scope: string;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly ordering: OrderingValue | null;
  readonly sameAuthorEdit: boolean;
};

export type UpdateClassification = {
  readonly cls: UpdateClass;
  readonly riskClass: 'A' | 'B' | 'C';
  readonly targetUnitId: string | null;
  readonly reason: string;
};

export const LOCKED_PRINCIPLE_REASON = 'locked principle; question only';

function result(
  cls: UpdateClass,
  riskClass: 'A' | 'B' | 'C',
  targetUnitId: string | null,
  reason: string,
): UpdateClassification {
  return { cls, riskClass, targetUnitId, reason };
}

function scopesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

type TimeBounds = { readonly validFrom: string | null; readonly validTo: string | null };
type Interval = { readonly start: number; readonly end: number };

function precisionOf(value: string): TimePrecision {
  if (/^\d{4}$/.test(value)) {
    return 'year';
  }
  if (/^\d{4}-\d{2}$/.test(value)) {
    return 'month';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return 'day';
  }
  return 'instant';
}

/** The half-open range a bound covers at its own precision; null when it does not parse. */
function boundRange(value: string): { readonly start: number; readonly end: number } | null {
  const range = expandPrecision(value, precisionOf(value));
  return range.ok ? { start: range.value.start.getTime(), end: range.value.end.getTime() } : null;
}

/** Open bounds extend forever; null when a bound does not parse. */
function interval(bounds: TimeBounds): Interval | null {
  let start = Number.NEGATIVE_INFINITY;
  let end = Number.POSITIVE_INFINITY;
  if (bounds.validFrom !== null) {
    const from = boundRange(bounds.validFrom);
    if (from === null) {
      return null;
    }
    start = from.start;
  }
  if (bounds.validTo !== null) {
    const to = boundRange(bounds.validTo);
    if (to === null) {
      return null;
    }
    end = to.end;
  }
  return { start, end };
}

/** Compares expanded ranges, so a coarse bound covers its whole period; an unparsable bound counts as overlapping so the conflict surfaces. */
function timesOverlap(a: TimeBounds, b: TimeBounds): boolean {
  const left = interval(a);
  const right = interval(b);
  if (left === null || right === null) {
    return true;
  }
  return left.start < right.end && right.start < left.end;
}

function numericParts(value: string): readonly number[] | null {
  const parts = value.split('.');
  const numbers = parts.map((part) =>
    /^\d+$/.test(part) ? Number.parseInt(part, 10) : Number.NaN,
  );
  return numbers.some(Number.isNaN) ? null : numbers;
}

function compareNumericParts(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) {
      return diff < 0 ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compares two ordering values of the same declared field. Returns null when there is no proof:
 * different fields, field `none`, or values that do not parse. Commit and deployment values are
 * ordinals supplied by the caller, decision dates compare as dates, schema versions as dotted numbers.
 */
function compareOrdering(a: OrderingValue, b: OrderingValue): -1 | 0 | 1 | null {
  if (a.field !== b.field || a.field === 'none') {
    return null;
  }
  if (a.field === 'decision-date') {
    const left = Date.parse(a.value);
    const right = Date.parse(b.value);
    if (Number.isNaN(left) || Number.isNaN(right)) {
      return null;
    }
    return left === right ? 0 : left < right ? -1 : 1;
  }
  const left = numericParts(a.value);
  const right = numericParts(b.value);
  if (left === null || right === null) {
    return null;
  }
  const order = compareNumericParts(left, right);
  return order === 0 ? 0 : order < 0 ? -1 : 1;
}

/** Compares two time bounds; the application layer supplies an interval-algebra implementation. */
export type RelateBounds = (a: TimeBounds, b: TimeBounds) => AllenRelation;

function isSequential(relation: AllenRelation): boolean {
  return (
    relation === 'before' || relation === 'meets' || relation === 'after' || relation === 'met_by'
  );
}

function lockedOutcome(unitId: string): UpdateClassification {
  return result('CONTEST', 'C', unitId, LOCKED_PRINCIPLE_REASON);
}

/**
 * Order of decision: no-op, duplicate, corroborate, supersede or contest, own-text update, add. A
 * locked principle always turns into a question. `equivalent` says whether two assertions state the
 * same thing; values then decide agreement. When `relate` is given, differing values over
 * overlapping intervals are always contested, and a strictly later ordering proof supersedes only
 * across sequential (before, meets, after, met_by) intervals.
 */
export function classifyUpdate(
  candidate: Candidate,
  neighbours: readonly Neighbour[],
  equivalent: (a: string, b: string) => boolean,
  relate?: RelateBounds,
): UpdateClassification {
  const related = neighbours.filter((n) => equivalent(candidate.assertion, n.assertion));
  const agreeing = related.filter((n) => n.value === candidate.value);
  const differing = related.filter((n) => n.value !== candidate.value);

  if (candidate.originKey.length === 0 && agreeing.length > 0) {
    return result(
      'NOOP',
      'A',
      null,
      'an equivalent assertion exists and the candidate adds no evidence',
    );
  }

  const duplicate = agreeing.find((n) => n.originKeys.includes(candidate.originKey));
  if (duplicate !== undefined) {
    return duplicate.lockedT1
      ? lockedOutcome(duplicate.unitId)
      : result('DUPLICATE', 'A', duplicate.unitId, 'same origin and equivalent assertion');
  }

  const corroborated = agreeing.find(
    (n) => scopesOverlap(candidate.scope, n.scope) && timesOverlap(candidate, n),
  );
  if (corroborated !== undefined) {
    return corroborated.lockedT1
      ? lockedOutcome(corroborated.unitId)
      : result(
          'CORROBORATE',
          'B',
          corroborated.unitId,
          'new origin states the same assertion over an overlapping time',
        );
  }

  const overlapsAt = (n: Neighbour): boolean =>
    relate === undefined ? timesOverlap(candidate, n) : !isSequential(relate(candidate, n));
  const overlapping = differing.filter(
    (n) => scopesOverlap(candidate.scope, n.scope) && overlapsAt(n),
  );
  const isOwnEdit = (n: Neighbour): boolean =>
    candidate.sameAuthorEdit && n.originKeys.includes(candidate.originKey);
  const own = overlapping.find(isOwnEdit);
  const conflicting = overlapping.filter((n) => !isOwnEdit(n));

  const locked = conflicting.find((n) => n.lockedT1);
  if (locked !== undefined) {
    return lockedOutcome(locked.unitId);
  }
  const first = conflicting[0];
  if (first !== undefined && relate !== undefined) {
    return result(
      'CONTEST',
      'C',
      first.unitId,
      'values differ over overlapping intervals in a shared scope; review decides',
    );
  }
  if (first !== undefined) {
    const proofs = conflicting.map((n) =>
      candidate.ordering !== null && n.ordering !== null
        ? compareOrdering(candidate.ordering, n.ordering)
        : null,
    );
    if (proofs.every((proof) => proof === 1)) {
      if (conflicting.length === 1) {
        return result(
          'SUPERSEDE',
          'C',
          first.unitId,
          'candidate is strictly later than the conflicting unit on the declared ordering; the old unit is closed',
        );
      }
      return result(
        'CONTEST',
        'C',
        first.unitId,
        'several conflicting units share ordering proof; each must be reviewed separately',
      );
    }
    const older = conflicting.find((_, index) => proofs[index] === -1);
    if (older !== undefined) {
      return result(
        'CONTEST',
        'C',
        older.unitId,
        'candidate is older than an existing unit on the declared ordering',
      );
    }
    return result(
      'CONTEST',
      'C',
      first.unitId,
      'values differ in overlapping scope and time without an ordering proof for every unit',
    );
  }

  if (relate !== undefined && own === undefined) {
    const sequential = differing.filter(
      (n) =>
        scopesOverlap(candidate.scope, n.scope) &&
        !isOwnEdit(n) &&
        isSequential(relate(candidate, n)),
    );
    const lockedSequential = sequential.find((n) => n.lockedT1);
    const firstSequential = sequential[0];
    const proven = sequential.every(
      (n) =>
        candidate.ordering !== null &&
        n.ordering !== null &&
        compareOrdering(candidate.ordering, n.ordering) === 1,
    );
    if (firstSequential !== undefined && proven) {
      if (lockedSequential !== undefined) {
        return lockedOutcome(lockedSequential.unitId);
      }
      return sequential.length === 1
        ? result(
            'SUPERSEDE',
            'C',
            firstSequential.unitId,
            'candidate is strictly later on the declared ordering across sequential intervals; the old unit is closed',
          )
        : result(
            'CONTEST',
            'C',
            firstSequential.unitId,
            'several earlier units share ordering proof; each must be reviewed separately',
          );
    }
  }

  if (own !== undefined) {
    return own.lockedT1
      ? lockedOutcome(own.unitId)
      : result('UPDATE', 'B', own.unitId, 'author edits their own proposed text');
  }

  return result('ADD', 'B', null, 'no neighbour states or contradicts this assertion');
}
