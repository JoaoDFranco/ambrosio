// SPDX-License-Identifier: Apache-2.0
// Allen's thirteen interval relations over half-open UTC intervals with calendar precision.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { AllenRelation } from '@ambrosio/schemas';

export type Precision = 'year' | 'month' | 'day' | 'instant';

/** UTC milliseconds, half-open `[start, end)`; a null end is open-ended. */
export type Interval = {
  readonly start: number;
  readonly end: number | null;
  readonly precision: Precision;
};

const COARSENESS: Readonly<Record<Precision, number>> = { year: 3, month: 2, day: 1, instant: 0 };

export function makeInterval(
  start: number,
  end: number | null,
  precision: Precision,
): Result<Interval> {
  if (!Number.isFinite(start) || (end !== null && !Number.isFinite(end))) {
    return err(appError('validation_failed', 'interval bounds must be finite numbers'));
  }
  if (end !== null && end <= start) {
    return err(appError('validation_failed', 'interval end must be after its start'));
  }
  return ok({ start, end, precision });
}

function floorTo(ms: number, precision: Precision): number {
  const d = new Date(ms);
  switch (precision) {
    case 'year':
      return Date.UTC(d.getUTCFullYear(), 0, 1);
    case 'month':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    case 'day':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    case 'instant':
      return ms;
  }
}

function ceilTo(ms: number, precision: Precision): number {
  const floor = floorTo(ms, precision);
  if (floor === ms) {
    return ms;
  }
  const d = new Date(floor);
  switch (precision) {
    case 'year':
      return Date.UTC(d.getUTCFullYear() + 1, 0, 1);
    case 'month':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    case 'day':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    case 'instant':
      return ms;
  }
}

function coarser(a: Precision, b: Precision): Precision {
  return COARSENESS[a] >= COARSENESS[b] ? a : b;
}

/** Exactly one of the thirteen relations; endpoints are widened to the coarser precision of the pair. */
export function relate(a: Interval, b: Interval): AllenRelation {
  const precision = coarser(a.precision, b.precision);
  const as = floorTo(a.start, precision);
  const bs = floorTo(b.start, precision);
  const ae = a.end === null ? Number.POSITIVE_INFINITY : ceilTo(a.end, precision);
  const be = b.end === null ? Number.POSITIVE_INFINITY : ceilTo(b.end, precision);

  if (ae < bs) {
    return 'before';
  }
  if (ae === bs) {
    return 'meets';
  }
  if (be < as) {
    return 'after';
  }
  if (be === as) {
    return 'met_by';
  }
  if (as === bs) {
    return ae === be ? 'equals' : ae < be ? 'starts' : 'started_by';
  }
  if (ae === be) {
    return as > bs ? 'finishes' : 'finished_by';
  }
  if (as < bs) {
    return ae < be ? 'overlaps' : 'contains';
  }
  return ae < be ? 'during' : 'overlapped_by';
}

const INVERSES: Readonly<Record<AllenRelation, AllenRelation>> = {
  before: 'after',
  after: 'before',
  meets: 'met_by',
  met_by: 'meets',
  overlaps: 'overlapped_by',
  overlapped_by: 'overlaps',
  starts: 'started_by',
  started_by: 'starts',
  during: 'contains',
  contains: 'during',
  finishes: 'finished_by',
  finished_by: 'finishes',
  equals: 'equals',
};

export function inverse(r: AllenRelation): AllenRelation {
  return INVERSES[r];
}

/** True when the two intervals share at least one instant. */
export function overlapsInTime(r: AllenRelation): boolean {
  switch (r) {
    case 'overlaps':
    case 'starts':
    case 'during':
    case 'finishes':
    case 'equals':
    case 'overlapped_by':
    case 'started_by':
    case 'contains':
    case 'finished_by':
      return true;
    case 'before':
    case 'meets':
    case 'after':
    case 'met_by':
      return false;
  }
}
