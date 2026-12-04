// SPDX-License-Identifier: Apache-2.0
// Pure time helpers and Iso8601 parsing; all timestamps are UTC.

import { invariant } from './assert';
import { appError } from './errors';
import type { Result } from './result';
import { err, ok } from './result';

/** UTC instant serialized as RFC 3339 date-time with Z. */
export type Iso8601 = string;

const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseIntStrict(text: string): number {
  return Number.parseInt(text, 10);
}

function fractionToMs(fraction: string | undefined): number {
  if (fraction === undefined) {
    return 0;
  }
  const padded = `${fraction}000`.slice(0, 3);
  return Number.parseInt(padded, 10);
}

function isValidCivilDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isValidTimeOfDay(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isValidUtcOffset(offsetHours: number, offsetMinutes: number): boolean {
  return offsetHours >= 0 && offsetHours <= 23 && offsetMinutes >= 0 && offsetMinutes <= 59;
}

/** Serializes a {@link Date} to UTC ISO-8601; Invalid Date is a programmer error. */
export function toIso(date: Date): Iso8601 {
  invariant(!Number.isNaN(date.getTime()), 'Invalid Date');
  return date.toISOString();
}

/** Parses RFC 3339 date-times with explicit Z or numeric offset; fails closed on invalid input. */
export function parseIso(text: string): Result<Date> {
  if (text.length === 0) {
    return err(appError('validation_failed', 'empty ISO-8601 string'));
  }

  const match = DATE_TIME.exec(text);
  if (match === null) {
    return err(appError('validation_failed', 'invalid ISO-8601 date-time'));
  }

  const year = parseIntStrict(match[1] ?? '');
  const month = parseIntStrict(match[2] ?? '');
  const day = parseIntStrict(match[3] ?? '');
  const hour = parseIntStrict(match[4] ?? '');
  const minute = parseIntStrict(match[5] ?? '');
  const second = parseIntStrict(match[6] ?? '');
  const ms = fractionToMs(match[7]);
  const zone = match[8] ?? '';
  const offsetSign = match[9];
  const offsetHour = match[10];
  const offsetMinute = match[11];

  if (!isValidCivilDate(year, month, day)) {
    return err(appError('validation_failed', 'impossible calendar date'));
  }

  if (!isValidTimeOfDay(hour, minute, second)) {
    return err(appError('validation_failed', 'invalid ISO-8601 date-time'));
  }

  if (zone !== 'Z') {
    const offsetHours = parseIntStrict(offsetHour ?? '0');
    const offsetMinutes = parseIntStrict(offsetMinute ?? '0');
    if (!isValidUtcOffset(offsetHours, offsetMinutes)) {
      return err(appError('validation_failed', 'invalid ISO-8601 date-time'));
    }
  }

  let utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);

  if (zone !== 'Z') {
    const sign = offsetSign === '-' ? -1 : 1;
    const offsetHoursParsed = parseIntStrict(offsetHour ?? '0');
    const offsetMinutesParsed = parseIntStrict(offsetMinute ?? '0');
    const offsetMs = sign * (offsetHoursParsed * 3_600_000 + offsetMinutesParsed * 60_000);
    utcMs -= offsetMs;
  }

  const parsed = new Date(utcMs);
  if (Number.isNaN(parsed.getTime())) {
    return err(appError('validation_failed', 'invalid ISO-8601 date-time'));
  }

  return ok(parsed);
}

/** Returns a new {@link Date} shifted by {@code n} minutes without mutating {@code date}. */
export function addMinutes(date: Date, n: number): Date {
  return new Date(date.getTime() + n * 60_000);
}

/** Adds exact 24-hour UTC days; local-time and DST scheduling live elsewhere. */
export function addDays(date: Date, n: number): Date {
  return new Date(date.getTime() + n * 86_400_000);
}

/** Default chosen: whole minutes of (a − b), truncated toward zero. */
export function diffMinutes(a: Date, b: Date): number {
  return Math.trunc((a.getTime() - b.getTime()) / 60_000);
}

/** True when {@code a} is strictly before {@code b}. */
export function isBefore(a: Date, b: Date): boolean {
  return a.getTime() < b.getTime();
}
