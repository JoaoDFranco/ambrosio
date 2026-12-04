// SPDX-License-Identifier: Apache-2.0
// Schedule specs, next-run computation in local time, default job cadences and PR poll intervals.

import { appError, assertNever, type Result, err, ok } from '@ambrosio/kernel';
import type { JobKind, SettingValue, ToggleKey, ToggleMode } from '@ambrosio/schemas';
import { settingDefault } from '@ambrosio/schemas';

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export type Weekday = (typeof WEEKDAYS)[number];

export type ScheduleSpec =
  | { readonly kind: 'daily'; readonly at: string }
  | { readonly kind: 'weekly'; readonly day: Weekday; readonly at: string }
  | { readonly kind: 'interval'; readonly everyMinutes: number }
  | { readonly kind: 'adaptive'; readonly source: 'prsync' };

export type { JobKind };

export interface JobScheduleEntry {
  readonly kind: JobKind;
  readonly spec: ScheduleSpec;
  readonly toggleKey: ToggleKey | null;
}

export type PrPollActivity = 'active' | 'idle' | 'merged_recent' | 'done';

export interface PrPollSettings {
  readonly 'prsync.activeIntervalSec': SettingValue<'prsync.activeIntervalSec'>;
  readonly 'prsync.idleIntervalMin': SettingValue<'prsync.idleIntervalMin'>;
  readonly 'prsync.postMergeDays': SettingValue<'prsync.postMergeDays'>;
}

export interface PrPollMergeContext {
  readonly mergedAt: Date;
  readonly now: Date;
}

// Default chosen: run at the first valid instant after a spring-forward gap.
export const DST_GAP_POLICY = 'first_valid_after_gap' as const;

// Default chosen: run once on the first occurrence during a repeated fall-back hour.
export const DST_REPEATED_HOUR_POLICY = 'first_occurrence' as const;

const HH_MM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const WEEKDAY_TO_JS: Readonly<Record<Weekday, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function isWeekday(value: string): value is Weekday {
  return (WEEKDAYS as readonly string[]).includes(value);
}

function parseHhMm(value: string): Result<{ hour: number; minute: number }> {
  const match = HH_MM_PATTERN.exec(value);
  if (match === null) {
    return err(
      appError('validation_failed', 'time must be HH:MM with zero-padded hours and minutes'),
    );
  }
  return ok({ hour: Number(match[1]), minute: Number(match[2]) });
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: number;
}

function readPart(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const found = parts.find((part) => part.type === type);
  if (found === undefined) {
    return 0;
  }
  return Number(found.value);
}

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatterCache.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    zonedFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function getZonedParts(instant: Date, timeZone: string): ZonedParts {
  const formatter = getZonedFormatter(timeZone);
  const parts = formatter.formatToParts(instant);
  const weekdayToken = parts.find((part) => part.type === 'weekday')?.value ?? 'Sun';
  const weekdayMap: Readonly<Record<string, number>> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    year: readPart(parts, 'year'),
    month: readPart(parts, 'month'),
    day: readPart(parts, 'day'),
    hour: readPart(parts, 'hour'),
    minute: readPart(parts, 'minute'),
    second: readPart(parts, 'second'),
    weekday: weekdayMap[weekdayToken] ?? 0,
  };
}

function localWallClockToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Result<Date> {
  const targetDayStart = Date.UTC(year, month - 1, day, 12, 0, 0);
  const searchWindowMinutes = (24 + 14) * 60;
  let match: Date | null = null;
  for (
    let offsetMinutes = -searchWindowMinutes;
    offsetMinutes <= searchWindowMinutes;
    offsetMinutes += 1
  ) {
    const candidate = new Date(targetDayStart + offsetMinutes * 60_000);
    const parts = getZonedParts(candidate, timeZone);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      if (match === null) {
        match = candidate;
      } else if (candidate.getTime() < match.getTime()) {
        match = candidate;
      }
    }
  }
  if (match !== null) {
    return ok(match);
  }
  if (DST_GAP_POLICY === 'first_valid_after_gap') {
    const windowStartMs = targetDayStart - searchWindowMinutes * 60_000;
    const windowEndMs = targetDayStart + searchWindowMinutes * 60_000;
    let lastBeforeGap: Date | null = null;
    for (let t = windowStartMs; t <= windowEndMs; t += 60_000) {
      const candidate = new Date(t);
      const parts = getZonedParts(candidate, timeZone);
      if (parts.year !== year || parts.month !== month || parts.day !== day) {
        continue;
      }
      if (parts.hour < hour || (parts.hour === hour && parts.minute < minute)) {
        if (lastBeforeGap === null || candidate.getTime() > lastBeforeGap.getTime()) {
          lastBeforeGap = candidate;
        }
      }
    }
    const scanStartMs = lastBeforeGap !== null ? lastBeforeGap.getTime() + 60_000 : windowStartMs;
    for (let t = scanStartMs; t <= windowEndMs; t += 60_000) {
      const candidate = new Date(t);
      const parts = getZonedParts(candidate, timeZone);
      if (parts.year !== year || parts.month !== month || parts.day !== day) {
        continue;
      }
      if (parts.hour > hour || (parts.hour === hour && parts.minute >= minute)) {
        return ok(candidate);
      }
    }
  }
  return err(appError('validation_failed', 'no instant matches local wall clock'));
}

function addLocalDays(
  year: number,
  month: number,
  day: number,
  timeZone: string,
  days: number,
): { year: number; month: number; day: number } {
  const anchor = localWallClockToInstant(year, month, day, 12, 0, timeZone);
  if (!anchor.ok) {
    return { year, month, day: day + days };
  }
  const shifted = new Date(anchor.value.getTime() + days * 86_400_000);
  const parts = getZonedParts(shifted, timeZone);
  return { year: parts.year, month: parts.month, day: parts.day };
}

function daysUntilWeekday(fromWeekday: number, targetWeekday: number): number {
  const delta = (targetWeekday - fromWeekday + 7) % 7;
  return delta;
}

/** Parses untrusted schedule JSON into a closed {@link ScheduleSpec}. */
export function parseScheduleSpec(input: unknown): Result<ScheduleSpec> {
  if (input === null || typeof input !== 'object') {
    return err(appError('validation_failed', 'schedule spec must be an object'));
  }
  const record = input as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'daily') {
    const at = record['at'];
    if (typeof at !== 'string') {
      return err(appError('validation_failed', 'daily schedule requires at'));
    }
    const parsed = parseHhMm(at);
    if (!parsed.ok) {
      return err(appError('validation_failed', parsed.error.message));
    }
    return ok({ kind: 'daily', at });
  }
  if (kind === 'weekly') {
    const day = record['day'];
    const at = record['at'];
    if (typeof day !== 'string' || !isWeekday(day)) {
      return err(appError('validation_failed', 'weekly schedule requires weekday mon..sun'));
    }
    if (typeof at !== 'string') {
      return err(appError('validation_failed', 'weekly schedule requires at'));
    }
    const parsed = parseHhMm(at);
    if (!parsed.ok) {
      return err(appError('validation_failed', parsed.error.message));
    }
    return ok({ kind: 'weekly', day, at });
  }
  if (kind === 'interval') {
    const everyMinutes = record['everyMinutes'];
    if (typeof everyMinutes !== 'number' || !Number.isInteger(everyMinutes) || everyMinutes <= 0) {
      return err(
        appError('validation_failed', 'interval schedule requires positive integer minutes'),
      );
    }
    return ok({ kind: 'interval', everyMinutes });
  }
  if (kind === 'adaptive') {
    if (record['source'] !== 'prsync') {
      return err(appError('validation_failed', 'adaptive schedule requires source prsync'));
    }
    return ok({ kind: 'adaptive', source: 'prsync' });
  }
  return err(appError('validation_failed', 'unknown schedule kind'));
}

/** Computes the next run instant strictly after `after` in the given IANA time zone. */
export function nextRunAt(spec: ScheduleSpec, after: Date, timeZone: string): Result<Date> {
  if (!isValidTimeZone(timeZone)) {
    return err(appError('validation_failed', 'unknown time zone'));
  }
  switch (spec.kind) {
    case 'adaptive':
      return err(appError('validation_failed', 'adaptive schedules are not time-materialised'));
    case 'interval': {
      const stepMs = spec.everyMinutes * 60_000;
      let candidate = new Date(after.getTime() + stepMs);
      while (candidate.getTime() <= after.getTime()) {
        candidate = new Date(candidate.getTime() + stepMs);
      }
      return ok(candidate);
    }
    case 'daily': {
      const parsed = parseHhMm(spec.at);
      if (!parsed.ok) {
        return err(appError('validation_failed', parsed.error.message));
      }
      const afterLocal = getZonedParts(after, timeZone);
      for (let dayOffset = 0; dayOffset < 370; dayOffset += 1) {
        const date = addLocalDays(
          afterLocal.year,
          afterLocal.month,
          afterLocal.day,
          timeZone,
          dayOffset,
        );
        const instant = localWallClockToInstant(
          date.year,
          date.month,
          date.day,
          parsed.value.hour,
          parsed.value.minute,
          timeZone,
        );
        if (!instant.ok) {
          continue;
        }
        if (instant.value.getTime() > after.getTime()) {
          return ok(instant.value);
        }
      }
      return err(appError('validation_failed', 'could not compute next daily run'));
    }
    case 'weekly': {
      const parsed = parseHhMm(spec.at);
      if (!parsed.ok) {
        return err(appError('validation_failed', parsed.error.message));
      }
      const targetWeekday = WEEKDAY_TO_JS[spec.day];
      const afterLocal = getZonedParts(after, timeZone);
      for (let weekOffset = 0; weekOffset < 60; weekOffset += 1) {
        const baseOffset = daysUntilWeekday(afterLocal.weekday, targetWeekday) + weekOffset * 7;
        const date = addLocalDays(
          afterLocal.year,
          afterLocal.month,
          afterLocal.day,
          timeZone,
          baseOffset,
        );
        const instant = localWallClockToInstant(
          date.year,
          date.month,
          date.day,
          parsed.value.hour,
          parsed.value.minute,
          timeZone,
        );
        if (!instant.ok) {
          continue;
        }
        if (instant.value.getTime() > after.getTime()) {
          return ok(instant.value);
        }
      }
      return err(appError('validation_failed', 'could not compute next weekly run'));
    }
    default:
      return assertNever(spec);
  }
}

export const DEFAULT_JOB_SCHEDULES: readonly JobScheduleEntry[] = [
  {
    kind: 'prsync.poll',
    spec: { kind: 'adaptive', source: 'prsync' },
    toggleKey: 'prsync.enabled',
  },
  {
    kind: 'sweep.daily',
    spec: { kind: 'daily', at: settingDefault('sweep.at') },
    toggleKey: 'sweep.daily',
  },
  { kind: 'digest.overnight', spec: { kind: 'daily', at: '07:00' }, toggleKey: null },
  { kind: 'digest.daily', spec: { kind: 'daily', at: '07:30' }, toggleKey: null },
  { kind: 'digest.weekly', spec: { kind: 'weekly', day: 'fri', at: '16:00' }, toggleKey: null },
  {
    kind: 'curation.weekly',
    spec: { kind: 'weekly', day: 'mon', at: '07:00' },
    toggleKey: 'maintenance.schedule.enabled',
  },
  {
    kind: 'ecosystem.rescan',
    spec: { kind: 'weekly', day: 'mon', at: '08:00' },
    toggleKey: 'ecosystem.scan',
  },
  {
    kind: 'intake.staleness',
    spec: { kind: 'interval', everyMinutes: settingDefault('intake.stalenessMinutes') },
    toggleKey: 'intake.enabled',
  },
  {
    kind: 'improver.weekly',
    spec: { kind: 'weekly', day: 'sun', at: '20:00' },
    toggleKey: 'improver.enabled',
  },
  { kind: 'work.retention', spec: { kind: 'daily', at: '03:00' }, toggleKey: null },
  {
    kind: 'catalogue.sync',
    spec: { kind: 'daily', at: '09:00' },
    toggleKey: 'agents.catalogue.team',
  },
  {
    kind: 'signal.consume',
    spec: { kind: 'interval', everyMinutes: 1 },
    toggleKey: 'signals.enabled',
  },
  { kind: 'ingest.priority', spec: { kind: 'interval', everyMinutes: 5 }, toggleKey: null },
  {
    kind: 'reindex.shadow',
    spec: { kind: 'daily', at: '04:00' },
    toggleKey: 'retrieval.shadowReindex',
  },
  {
    kind: 'federation.sync',
    spec: { kind: 'interval', everyMinutes: 30 },
    toggleKey: 'brain.federation.enabled',
  },
  {
    kind: 't3.retirement',
    spec: { kind: 'weekly', day: 'mon', at: '06:00' },
    toggleKey: 'brain.t3AutoRetirementProbe',
  },
  {
    kind: 'calibration.recompute',
    spec: { kind: 'weekly', day: 'sun', at: '21:00' },
    toggleKey: null,
  },
  { kind: 'changeset.gate', spec: { kind: 'interval', everyMinutes: 5 }, toggleKey: null },
  { kind: 'changeset.mirror', spec: { kind: 'interval', everyMinutes: 5 }, toggleKey: null },
];

export interface WakeTriggeredJob {
  readonly kind: JobKind;
  readonly toggleKey: ToggleKey;
}

/** Jobs started by wake and boot events instead of a cron entry. */
export const WAKE_TRIGGERED_JOBS: readonly WakeTriggeredJob[] = [
  { kind: 'dream.wake_catchup', toggleKey: 'dream.enabled' },
];

/** True when the schedule's toggle mode allows enqueueing a run. */
export function isScheduleEnabled(entry: JobScheduleEntry, mode: ToggleMode): boolean {
  if (entry.toggleKey === null) {
    return true;
  }
  if (mode === 'on' || mode === 'locked_on') {
    return true;
  }
  return false;
}

/** True when the toggle of a wake-triggered job allows a run; shadow mode still runs it. */
export function isWakeJobEnabled(
  kind: JobKind,
  toggles: Readonly<Partial<Record<ToggleKey, ToggleMode>>>,
): boolean {
  const job = WAKE_TRIGGERED_JOBS.find((candidate) => candidate.kind === kind);
  if (job === undefined) {
    return false;
  }
  const mode = toggles[job.toggleKey];
  return mode === 'on' || mode === 'locked_on' || mode === 'shadow';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function daysBetween(start: Date, end: Date): number {
  return (end.getTime() - start.getTime()) / 86_400_000;
}

/** Maps PR activity to the next poll interval in seconds, or null when polling should stop. */
export function prPollIntervalSeconds(
  activity: PrPollActivity,
  settings: PrPollSettings,
  merge?: PrPollMergeContext,
): number | null {
  switch (activity) {
    case 'active':
      return clamp(settings['prsync.activeIntervalSec'], 60, 120);
    case 'idle':
      return settings['prsync.idleIntervalMin'] * 60;
    case 'merged_recent': {
      if (merge === undefined) {
        return null;
      }
      const elapsedDays = daysBetween(merge.mergedAt, merge.now);
      if (elapsedDays <= settings['prsync.postMergeDays']) {
        return 86_400;
      }
      return null;
    }
    case 'done':
      return null;
    default:
      return assertNever(activity);
  }
}
