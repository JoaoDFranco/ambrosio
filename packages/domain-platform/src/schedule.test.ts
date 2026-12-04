// SPDX-License-Identifier: Apache-2.0
import { JOB_KINDS, TOGGLE_KEYS, settingDefault } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_JOB_SCHEDULES,
  WAKE_TRIGGERED_JOBS,
  isScheduleEnabled,
  isWakeJobEnabled,
  nextRunAt,
  parseScheduleSpec,
  prPollIntervalSeconds,
} from './schedule';

describe('nextRunAt daily sweep', () => {
  it('returns the next 05:00 local in Europe/Lisbon on the same day when called at 04:59', () => {
    const after = new Date('2026-06-15T03:59:00.000Z');
    const spec = parseScheduleSpec({ kind: 'daily', at: '05:00' });
    expect(spec.ok).toBe(true);
    if (!spec.ok) {
      return;
    }
    const next = nextRunAt(spec.value, after, 'Europe/Lisbon');
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.value.getTime()).toBeGreaterThan(after.getTime());
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Lisbon',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(next.value);
    expect(local).toBe('05:00');
    const sameDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Lisbon',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(next.value);
    expect(sameDay).toBe('2026-06-15');
  });
});

describe('nextRunAt weekly digest', () => {
  it('skips to the next Friday when called at Friday 16:00 exactly', () => {
    const after = new Date('2026-06-19T15:00:00.000Z');
    const spec = parseScheduleSpec({ kind: 'weekly', day: 'fri', at: '16:00' });
    expect(spec.ok).toBe(true);
    if (!spec.ok) {
      return;
    }
    const next = nextRunAt(spec.value, after, 'Europe/Lisbon');
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.value.getTime()).toBeGreaterThan(after.getTime());
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Lisbon',
      weekday: 'short',
    }).format(next.value);
    expect(weekday).toBe('Fri');
    const localDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Lisbon',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(next.value);
    expect(localDate).toBe('2026-06-26');
  });
});

describe('nextRunAt DST', () => {
  it('runs at the first valid instant after a spring-forward gap', () => {
    const spec = parseScheduleSpec({ kind: 'daily', at: '01:30' });
    expect(spec.ok).toBe(true);
    if (!spec.ok) {
      return;
    }
    const after = new Date('2026-03-28T02:00:00.000Z');
    const next = nextRunAt(spec.value, after, 'Europe/Lisbon');
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.value.toISOString()).toBe('2026-03-29T01:00:00.000Z');
  });

  it('runs once on the first occurrence during a repeated fall-back hour', () => {
    const spec = parseScheduleSpec({ kind: 'daily', at: '01:30' });
    expect(spec.ok).toBe(true);
    if (!spec.ok) {
      return;
    }
    const after = new Date('2026-10-24T23:00:00.000Z');
    const first = nextRunAt(spec.value, after, 'Europe/Lisbon');
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    const second = nextRunAt(spec.value, first.value, 'Europe/Lisbon');
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.getTime()).toBeGreaterThan(first.value.getTime());
    const gapHours = (second.value.getTime() - first.value.getTime()) / 3_600_000;
    expect(gapHours).toBeGreaterThan(20);
  });
});

describe('prPollIntervalSeconds', () => {
  const settings = {
    'prsync.activeIntervalSec': settingDefault('prsync.activeIntervalSec'),
    'prsync.idleIntervalMin': settingDefault('prsync.idleIntervalMin'),
    'prsync.postMergeDays': settingDefault('prsync.postMergeDays'),
  };

  it('clamps active polling to 60-120 seconds', () => {
    expect(prPollIntervalSeconds('active', { ...settings, 'prsync.activeIntervalSec': 59 })).toBe(
      60,
    );
    expect(prPollIntervalSeconds('active', { ...settings, 'prsync.activeIntervalSec': 121 })).toBe(
      120,
    );
    expect(prPollIntervalSeconds('active', settings)).toBe(90);
  });

  it('uses 900 seconds for idle PRs', () => {
    expect(prPollIntervalSeconds('idle', settings)).toBe(900);
  });

  it('returns null for merged_recent when merge context is omitted', () => {
    expect(prPollIntervalSeconds('merged_recent', settings)).toBeNull();
  });

  it('polls merged PRs daily until post-merge days elapse', () => {
    const mergedAt = new Date('2026-01-01T12:00:00.000Z');
    const within = new Date('2026-01-03T12:00:00.000Z');
    expect(prPollIntervalSeconds('merged_recent', settings, { mergedAt, now: within })).toBe(
      86_400,
    );
    const after = new Date('2026-01-09T12:00:00.000Z');
    expect(prPollIntervalSeconds('merged_recent', settings, { mergedAt, now: after })).toBeNull();
    expect(prPollIntervalSeconds('done', settings)).toBeNull();
  });
});

describe('parseScheduleSpec and time zones', () => {
  it('rejects malformed daily time, unknown weekday and unknown time zone', () => {
    expect(parseScheduleSpec({ kind: 'daily', at: '24:00' }).ok).toBe(false);
    expect(parseScheduleSpec({ kind: 'daily', at: '5:7' }).ok).toBe(false);
    expect(parseScheduleSpec({ kind: 'weekly', day: 'funday', at: '10:00' }).ok).toBe(false);
    const spec = parseScheduleSpec({ kind: 'daily', at: '05:00' });
    expect(spec.ok).toBe(true);
    if (!spec.ok) {
      return;
    }
    expect(nextRunAt(spec.value, new Date('2026-01-01T00:00:00.000Z'), 'Not/A_Zone').ok).toBe(
      false,
    );
    const kiritimati = parseScheduleSpec({ kind: 'daily', at: '00:30' });
    expect(kiritimati.ok).toBe(true);
    if (!kiritimati.ok) {
      return;
    }
    const early = nextRunAt(
      kiritimati.value,
      new Date('2026-06-14T10:00:00.000Z'),
      'Pacific/Kiritimati',
    );
    expect(early.ok).toBe(true);
  });
});

describe('DEFAULT_JOB_SCHEDULES', () => {
  it('lists one schedule for every job kind except the wake-triggered ones', () => {
    const wakeKinds = WAKE_TRIGGERED_JOBS.map((job) => job.kind);
    const scheduled = DEFAULT_JOB_SCHEDULES.map((entry) => entry.kind).sort();
    const expected = JOB_KINDS.filter((kind) => !wakeKinds.includes(kind)).sort();
    expect(scheduled).toEqual(expected);
    expect(DEFAULT_JOB_SCHEDULES).toHaveLength(19);
  });

  it('has twenty job kinds and no nightly dream kind', () => {
    expect(JOB_KINDS).toHaveLength(20);
    expect((JOB_KINDS as readonly string[]).includes('dream.nightly')).toBe(false);
    expect((JOB_KINDS as readonly string[]).includes('retention.cleanup')).toBe(false);
  });

  it('maps every non-null toggle key onto the toggle registry', () => {
    for (const entry of [...DEFAULT_JOB_SCHEDULES, ...WAKE_TRIGGERED_JOBS]) {
      if (entry.toggleKey !== null) {
        expect(TOGGLE_KEYS).toContain(entry.toggleKey);
      }
    }
  });

  it('gates schedules on their toggle mode', () => {
    const prsync = DEFAULT_JOB_SCHEDULES.find((entry) => entry.kind === 'prsync.poll');
    expect(prsync?.toggleKey).toBe('prsync.enabled');
    expect(prsync?.spec).toEqual({ kind: 'adaptive', source: 'prsync' });
    const consume = DEFAULT_JOB_SCHEDULES.find((entry) => entry.kind === 'signal.consume');
    expect(consume).toBeDefined();
    if (consume === undefined) {
      return;
    }
    expect(isScheduleEnabled(consume, 'on')).toBe(true);
    expect(isScheduleEnabled(consume, 'shadow')).toBe(false);
    expect(isScheduleEnabled(consume, 'off')).toBe(false);
    expect(
      isScheduleEnabled(
        { kind: 'digest.daily', toggleKey: null, spec: { kind: 'daily', at: '07:30' } },
        'off',
      ),
    ).toBe(true);
  });
});

describe('isWakeJobEnabled', () => {
  it('allows shadow mode and rejects off or unknown jobs', () => {
    expect(isWakeJobEnabled('dream.wake_catchup', { 'dream.enabled': 'shadow' })).toBe(true);
    expect(isWakeJobEnabled('dream.wake_catchup', { 'dream.enabled': 'on' })).toBe(true);
    expect(isWakeJobEnabled('dream.wake_catchup', { 'dream.enabled': 'off' })).toBe(false);
    expect(isWakeJobEnabled('dream.wake_catchup', {})).toBe(false);
    expect(isWakeJobEnabled('work.retention', { 'dream.enabled': 'on' })).toBe(false);
  });
});
