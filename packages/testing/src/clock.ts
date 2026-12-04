// SPDX-License-Identifier: Apache-2.0
import { invariant, type Clock, type Iso8601 } from '@ambrosio/kernel';

/** Default chosen: fixed deterministic epoch so offline tests never read wall-clock time. */
export const FAKE_CLOCK_START = '2026-01-15T12:00:00.000Z' as const satisfies Iso8601;

export type FakeClockAdvance = {
  readonly ms?: number;
  readonly seconds?: number;
  readonly minutes?: number;
  readonly hours?: number;
  readonly days?: number;
};

function parseStart(start: Date | Iso8601): Date {
  const date = start instanceof Date ? new Date(start.getTime()) : new Date(start);
  invariant(!Number.isNaN(date.getTime()), 'clock time must be a valid date');
  return date;
}

/** Injectable clock with explicit time control for deterministic tests. */
export class FakeClock implements Clock {
  private current: Date;

  constructor(start: Date | Iso8601 = FAKE_CLOCK_START) {
    this.current = parseStart(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(delta: FakeClockAdvance): void {
    const ms =
      (delta.ms ?? 0) +
      (delta.seconds ?? 0) * 1_000 +
      (delta.minutes ?? 0) * 60_000 +
      (delta.hours ?? 0) * 3_600_000 +
      (delta.days ?? 0) * 86_400_000;
    invariant(
      Number.isFinite(ms) && ms >= 0,
      'advance delta must be a non-negative finite duration',
    );
    this.current = new Date(this.current.getTime() + ms);
  }

  set(date: Date | Iso8601): void {
    this.current = parseStart(date);
  }
}
