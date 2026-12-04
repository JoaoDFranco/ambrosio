// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { CanonicalJsonError } from './canonical-json';
import { PAYLOAD_HASH_PREFIX, hashPayload, isPayloadHash } from './hash';

const MANIFEST_FIXTURE = {
  schema: 'ambrosio.context-manifest/v1',
  ticket: 'PROJ-12',
  sections: ['approvals', 'intake', 'review'],
} as const;

const MANIFEST_GOLDEN = 'sha256:968b20917194b561cbe983c4f28b673ad3e1746a3192153568446d53fb06323e';

describe('payload binding', () => {
  it('hashPayload is identical for reordered keys and differs when one leaf changes', () => {
    const left = { action: 'slack.post', channel: '#ops', text: 'hi' };
    const reordered = { text: 'hi', action: 'slack.post', channel: '#ops' };
    const changed = { action: 'slack.post', channel: '#ops', text: 'bye' };
    expect(hashPayload(left)).toBe(hashPayload(reordered));
    expect(hashPayload(left)).not.toBe(hashPayload(changed));
  });
});

describe('payload hash format', () => {
  it('hashPayload output satisfies isPayloadHash and starts with sha256:', () => {
    const hash = hashPayload({ ok: true });
    expect(hash.startsWith(PAYLOAD_HASH_PREFIX)).toBe(true);
    expect(isPayloadHash(hash)).toBe(true);
  });
});

describe('reproducible content hash', () => {
  it('hashPayload of a fixed manifest fixture equals a recorded golden hash', () => {
    expect(hashPayload(MANIFEST_FIXTURE)).toBe(MANIFEST_GOLDEN);
  });
});

describe('error propagation and validation', () => {
  it('hashPayload propagates CanonicalJsonError; isPayloadHash rejects malformed hashes', () => {
    expect(() => hashPayload(Number.NaN)).toThrow(CanonicalJsonError);

    expect(isPayloadHash('sha256:' + 'a'.repeat(64))).toBe(true);
    expect(isPayloadHash('SHA256:' + 'a'.repeat(64))).toBe(false);
    expect(isPayloadHash('sha256:' + 'A'.repeat(64))).toBe(false);
    expect(isPayloadHash('sha256:' + 'a'.repeat(63))).toBe(false);
    expect(isPayloadHash('a'.repeat(64))).toBe(false);
  });
});
