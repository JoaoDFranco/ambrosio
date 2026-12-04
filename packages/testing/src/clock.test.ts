// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { InvariantError } from '@ambrosio/kernel';

import { FAKE_CLOCK_START, FakeClock } from './clock';

describe('FakeClock', () => {
  it('now returns a copy that callers cannot mutate and advance by 15 minutes moves now exactly', () => {
    const clock = new FakeClock('2026-02-01T00:00:00.000Z');
    const first = clock.now();
    first.setUTCMinutes(first.getUTCMinutes() + 999);
    expect(clock.now().toISOString()).toBe('2026-02-01T00:00:00.000Z');
    clock.advance({ minutes: 15 });
    expect(clock.now().toISOString()).toBe('2026-02-01T00:15:00.000Z');
  });

  it('advance rejects negative deltas and set is the only way to move backwards', () => {
    const clock = new FakeClock('2026-02-01T00:00:00.000Z');
    expect(() => clock.advance({ minutes: -5 })).toThrow(InvariantError);
    expect(() => clock.advance({ ms: Number.NaN })).toThrow(InvariantError);
    expect(clock.now().toISOString()).toBe('2026-02-01T00:00:00.000Z');
  });

  it('set moves time backwards and default start equals FAKE_CLOCK_START', () => {
    const clock = new FakeClock();
    expect(clock.now().toISOString()).toBe(FAKE_CLOCK_START);
    clock.advance({ days: 1 });
    clock.set('2026-01-01T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
