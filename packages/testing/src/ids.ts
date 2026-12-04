// SPDX-License-Identifier: Apache-2.0
import type { IdGenerator } from '@ambrosio/kernel';

export type SequentialIdGeneratorOptions = {
  readonly seed?: number;
  readonly prefix?: string;
};

const VARIANT_NIBBLE = '8';

function seedSegment(seed: number, prefix: string): string {
  let mixed = seed & 0xffff;
  for (let index = 0; index < prefix.length; index += 1) {
    mixed = (mixed * 31 + prefix.charCodeAt(index)) & 0xffff;
  }
  return mixed.toString(16).padStart(4, '0');
}

/** Deterministic UUID v7-shaped ids for reproducible tests. */
export class SequentialIdGenerator implements IdGenerator {
  private counter = 0n;
  private readonly head: string;

  constructor(options?: SequentialIdGeneratorOptions) {
    const seed = options?.seed ?? 0;
    const prefix = options?.prefix ?? '';
    const segment = seedSegment(seed, prefix);
    this.head = `${segment}0000-0000-7000-${VARIANT_NIBBLE}000`;
  }

  peek(): string {
    return this.format(this.counter);
  }

  next(): string {
    const value = this.format(this.counter);
    this.counter += 1n;
    return value;
  }

  reset(): void {
    this.counter = 0n;
  }

  private format(counter: bigint): string {
    const tail = counter.toString(16).padStart(12, '0');
    return `${this.head}-${tail}`;
  }
}
