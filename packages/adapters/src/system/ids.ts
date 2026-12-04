// SPDX-License-Identifier: Apache-2.0
import { randomBytes as cryptoRandomBytes } from 'node:crypto';

import type { Clock, IdGenerator } from '@ambrosio/kernel';

export type RandomBytesSource = (size: number) => Uint8Array;

const VERSION_7 = 0x7;
const VARIANT_10 = 0x80;
const MAX_COUNTER = 0x0fff;

function defaultRandomBytes(size: number): Uint8Array {
  return cryptoRandomBytes(size);
}

function formatUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** UUID v7 generator with monotonic ordering within the same millisecond. */
export class UuidV7Generator implements IdGenerator {
  private readonly clock: Clock;
  private readonly randomBytes: RandomBytesSource;
  private lastTimestampMs = -1;
  private counter = 0;

  constructor(clock: Clock, randomBytes: RandomBytesSource = defaultRandomBytes) {
    this.clock = clock;
    this.randomBytes = randomBytes;
  }

  next(): string {
    let timestampMs = this.clock.now().getTime();
    if (timestampMs < this.lastTimestampMs) {
      timestampMs = this.lastTimestampMs;
    }

    if (timestampMs === this.lastTimestampMs) {
      this.counter += 1;
      if (this.counter > MAX_COUNTER) {
        timestampMs += 1;
        this.counter = 0;
        this.lastTimestampMs = timestampMs;
      }
    } else {
      this.lastTimestampMs = timestampMs;
      this.counter = randomInt12(this.randomBytes);
    }

    return formatUuid(encodeUuidV7(timestampMs, this.counter, this.randomBytes));
  }
}

function randomInt12(randomBytes: RandomBytesSource): number {
  const bytes = randomBytes(2);
  const high = bytes[0] ?? 0;
  const low = bytes[1] ?? 0;
  return ((high << 8) | low) & MAX_COUNTER;
}

function encodeUuidV7(
  timestampMs: number,
  counter: number,
  randomBytes: RandomBytesSource,
): Uint8Array {
  const bytes = new Uint8Array(16);
  let ts = timestampMs;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = ts & 0xff;
    ts = Math.floor(ts / 256);
  }

  bytes[6] = (VERSION_7 << 4) | ((counter >>> 8) & 0x0f);
  bytes[7] = counter & 0xff;

  const rand = randomBytes(8);
  bytes[8] = ((rand[0] ?? 0) & 0x3f) | VARIANT_10;
  bytes[9] = rand[1] ?? 0;
  bytes[10] = rand[2] ?? 0;
  bytes[11] = rand[3] ?? 0;
  bytes[12] = rand[4] ?? 0;
  bytes[13] = rand[5] ?? 0;
  bytes[14] = rand[6] ?? 0;
  bytes[15] = rand[7] ?? 0;

  return bytes;
}

export function parseUuidVersion(uuid: string): number {
  const normalized = uuid.trim().toLowerCase();
  const parts = normalized.split('-');
  if (parts.length !== 5 || parts[2] === undefined || parts[2].length < 1) {
    return -1;
  }
  const versionNibble = parseInt(parts[2].slice(0, 1), 16);
  return Number.isNaN(versionNibble) ? -1 : versionNibble;
}

export function parseUuidVariantBits(uuid: string): number {
  const normalized = uuid.trim().toLowerCase();
  const parts = normalized.split('-');
  if (parts.length !== 5 || parts[3] === undefined || parts[3].length < 1) {
    return -1;
  }
  const first = parseInt(parts[3].slice(0, 1), 16);
  return Number.isNaN(first) ? -1 : first;
}

export function parseUuidTimestampMs(uuid: string): number {
  const normalized = uuid.trim().toLowerCase().replace(/-/g, '');
  if (normalized.length !== 32) {
    return -1;
  }
  const timeHex = normalized.slice(0, 12);
  const ms = Number.parseInt(timeHex, 16);
  return Number.isNaN(ms) ? -1 : ms;
}
