// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { UuidSchema, validate } from '@ambrosio/schemas';

import { SequentialIdGenerator } from './ids';

describe('SequentialIdGenerator', () => {
  it('next yields version-7 variant-10 lower-case UUIDs that pass the Uuid schema and increase strictly', () => {
    const generator = new SequentialIdGenerator();
    const first = generator.next();
    const second = generator.next();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first[14]).toBe('7');
    expect(first[19]).toBe('8');
    expect(validate(UuidSchema, first).ok).toBe(true);
    expect(validate(UuidSchema, second).ok).toBe(true);
    expect(second > first).toBe(true);
  });

  it('reset restarts the sequence and seeded generators produce disjoint ids', () => {
    const generator = new SequentialIdGenerator();
    generator.next();
    generator.next();
    generator.reset();
    expect(generator.peek()).toBe(generator.next());
    const alpha = new SequentialIdGenerator({ seed: 1 });
    const beta = new SequentialIdGenerator({ seed: 2 });
    const alphaId = alpha.next();
    const betaId = beta.next();
    expect(alphaId).not.toBe(betaId);
    expect(alphaId.slice(0, 4)).not.toBe(betaId.slice(0, 4));
  });
});
