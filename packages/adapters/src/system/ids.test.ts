// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { Clock } from '@ambrosio/kernel';

import {
  parseUuidTimestampMs,
  parseUuidVariantBits,
  parseUuidVersion,
  UuidV7Generator,
} from './ids.js';

class SteppedClock implements Clock {
  private current: Date;

  constructor(start: Date) {
    this.current = new Date(start.getTime());
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(instant: Date): void {
    this.current = new Date(instant.getTime());
  }
}

describe('UuidV7Generator', () => {
  it('writes version 7, variant 10, and the injected clock timestamp', () => {
    const instant = new Date('2026-04-01T12:34:56.789Z');
    const clock = new SteppedClock(instant);
    let call = 0;
    const generator = new UuidV7Generator(clock, (size) => {
      call += 1;
      return new Uint8Array(size).fill(call);
    });

    const id = generator.next();
    expect(parseUuidVersion(id)).toBe(7);
    expect(parseUuidVariantBits(id)).toBeGreaterThanOrEqual(8);
    expect(parseUuidTimestampMs(id)).toBe(instant.getTime());
  });

  it('keeps ids strictly increasing within one millisecond and when the clock moves backwards', () => {
    const instant = new Date('2026-04-02T00:00:00.000Z');
    const clock = new SteppedClock(instant);
    let randomCall = 0;
    const generator = new UuidV7Generator(clock, (size) => {
      randomCall += 1;
      return new Uint8Array(size).fill(randomCall);
    });

    const first = generator.next();
    const second = generator.next();
    expect(first < second).toBe(true);

    clock.set(new Date('2026-03-01T00:00:00.000Z'));
    const third = generator.next();
    expect(third > second).toBe(true);
  });
});
