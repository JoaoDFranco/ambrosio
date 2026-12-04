// SPDX-License-Identifier: Apache-2.0
// Turns date phrases into intervals anchored to a supplied creation time, never the system clock.

import { appError, err, type Result } from '@ambrosio/kernel';

import { makeInterval, type Interval } from './allen-13-relations';

export type TemporalAnchor = {
  readonly createdAt: string;
  readonly versionEpochs?: ReadonlyMap<string, string>;
};

const DAY_MS = 86_400_000;

function fail(text: string): Result<Interval> {
  return err(appError('validation_failed', `cannot read a time interval from "${text}"`));
}

function calendar(year: number, month: number, day: number): number | null {
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
    ? ms
    : null;
}

function parseAbsolute(text: string): Result<Interval> {
  const year = /^(\d{4})$/.exec(text);
  if (year?.[1] !== undefined) {
    const y = Number(year[1]);
    return makeInterval(Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1), 'year');
  }
  const month = /^(\d{4})-(\d{2})$/.exec(text);
  if (month?.[1] !== undefined && month[2] !== undefined) {
    const y = Number(month[1]);
    const m = Number(month[2]);
    return m >= 1 && m <= 12
      ? makeInterval(Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1), 'month')
      : fail(text);
  }
  const quarter = /^(\d{4})-[Qq]([1-4])$/.exec(text);
  if (quarter?.[1] !== undefined && quarter[2] !== undefined) {
    const y = Number(quarter[1]);
    const first = (Number(quarter[2]) - 1) * 3;
    return makeInterval(Date.UTC(y, first, 1), Date.UTC(y, first + 3, 1), 'month');
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day?.[1] !== undefined && day[2] !== undefined && day[3] !== undefined) {
    const start = calendar(Number(day[1]), Number(day[2]), Number(day[3]));
    return start === null ? fail(text) : makeInterval(start, start + DAY_MS, 'day');
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? fail(text) : makeInterval(ms, ms + 1, 'instant');
  }
  return fail(text);
}

function dayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function parseRelative(text: string, anchorMs: number): Result<Interval> | null {
  const today = dayStart(anchorMs);
  const anchor = new Date(anchorMs);
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  switch (text) {
    case 'today':
      return makeInterval(today, today + DAY_MS, 'day');
    case 'yesterday':
      return makeInterval(today - DAY_MS, today, 'day');
    case 'last week': {
      const sinceMonday = (anchor.getUTCDay() + 6) % 7;
      const thisMonday = today - sinceMonday * DAY_MS;
      return makeInterval(thisMonday - 7 * DAY_MS, thisMonday, 'day');
    }
    case 'last month':
      return makeInterval(Date.UTC(year, month - 1, 1), Date.UTC(year, month, 1), 'month');
    case 'next quarter': {
      const first = (Math.floor(month / 3) + 1) * 3;
      return makeInterval(Date.UTC(year, first, 1), Date.UTC(year, first + 3, 1), 'month');
    }
    default:
      break;
  }
  const ago = /^(\d{1,4}) days? ago$/.exec(text);
  if (ago?.[1] !== undefined) {
    const start = today - Number(ago[1]) * DAY_MS;
    return makeInterval(start, start + DAY_MS, 'day');
  }
  return null;
}

/**
 * Handles ISO dates and instants, quarters (`2026-Q3`), relative phrases, `since <date>` (open
 * end) and release versions looked up in the supplied epoch map.
 */
export function normalizeTemporal(text: string, anchor: TemporalAnchor): Result<Interval> {
  const anchorMs = Date.parse(anchor.createdAt);
  if (Number.isNaN(anchorMs)) {
    return err(appError('validation_failed', 'anchor createdAt is not a valid timestamp'));
  }
  const phrase = text.trim();
  const lower = phrase.toLowerCase();

  const since = /^since\s+(.+)$/.exec(lower);
  if (since?.[1] !== undefined) {
    const inner = normalizeTemporal(since[1], anchor);
    return inner.ok ? makeInterval(inner.value.start, null, inner.value.precision) : inner;
  }

  if (/^v\d+(?:\.\d+)*$/.test(lower)) {
    const epoch = anchor.versionEpochs?.get(lower) ?? anchor.versionEpochs?.get(phrase);
    if (epoch === undefined) {
      return err(appError('validation_failed', `unknown version epoch "${phrase}"`));
    }
    const inner = parseAbsolute(epoch.trim());
    return inner.ok ? makeInterval(inner.value.start, null, inner.value.precision) : inner;
  }

  const relative = parseRelative(lower, anchorMs);
  if (relative !== null) {
    return relative;
  }
  return parseAbsolute(phrase);
}
