// SPDX-License-Identifier: Apache-2.0
// Payload content hashes: approval tokens bind to the exact hash, and equal content always hashes equally.

import { canonicalJson } from './canonical-json';
import { sha256Hex } from './sha256';

export const PAYLOAD_HASH_PREFIX = 'sha256:' as const;

const PAYLOAD_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Returns `sha256:<hex>` of the canonical JSON for {@code value}. */
export function hashPayload(value: unknown): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(canonicalJson(value))}`;
}

/** Returns true when {@code text} is a well-formed payload hash. */
export function isPayloadHash(text: string): boolean {
  return PAYLOAD_HASH_PATTERN.test(text);
}
