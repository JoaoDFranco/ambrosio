// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { PII_PATTERNS, redact, scan } from './redaction';

describe('secret redaction', () => {
  it('redacts GitHub, Slack, AWS and PEM secrets with exact counts and no surviving material', () => {
    const github = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const slack = 'xoxb-1234567890-1234567890123-abcdefghijklmnopqrstuvwx';
    const aws = 'AKIAIOSFODNN7EXAMPLE';
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
    const text = `keys: ${github} ${slack} ${aws}\n${pem}`;
    const result = redact(text);
    expect(result.counts.secrets).toBe(4);
    expect(result.text).not.toContain(github);
    expect(result.text).not.toContain(slack);
    expect(result.text).not.toContain(aws);
    expect(result.text).not.toContain('MIIEowIBAAKCAQEA');
  });

  it('redacts JWT, Bearer, key-value and alternate GitHub token prefixes', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const bearer = 'Bearer abcdefgh12345678';
    const apiKey = 'api_key=12345678901234567890123456789012';
    const gho = 'gho_1234567890abcdefghijklmnopqrstuvwxyz';
    const ghs = 'ghs_1234567890abcdefghijklmnopqrstuvwxyz';
    const pat = 'github_pat_1234567890abcdefghijklmnopqrstuvwxyz';
    const text = `${jwt} ${bearer} ${apiKey} ${gho} ${ghs} ${pat}`;
    const result = redact(text);
    expect(result.counts.secrets).toBe(6);
    expect(result.text).not.toContain(jwt);
    expect(result.text).not.toContain('abcdefgh12345678');
    expect(result.text).not.toContain('12345678901234567890123456789012');
    expect(result.text).not.toContain(gho);
    expect(result.text).not.toContain(ghs);
    expect(result.text).not.toContain(pat);
  });
});

describe('PII and customer identifiers', () => {
  it('counts e-mail, phone and caller-supplied customer ids in the outbox scan fields', () => {
    const text = 'reach me at alice@example.com or +1-415-555-0100 cust: iter-user-991';
    const customerPattern = {
      kind: 'customerId' as const,
      label: 'customer_id',
      regex: /iter-user-\d+/g,
    };
    const result = redact(text, { extraPatterns: [customerPattern] });
    expect(result.counts.pii).toBe(2);
    expect(result.counts.customerIds).toBe(1);
    expect(result.text).not.toContain('alice@example.com');
    expect(result.text).not.toContain('415-555-0100');
    expect(result.text).not.toContain('iter-user-991');
  });

  it('does not treat dates and version numbers as phone numbers', () => {
    const text = 'version 2 released 2026-10-30';
    expect(scan(text).pii).toBe(0);
    expect(scan('+1-415-555-0100').pii).toBe(1);
  });

  it('finishes when caller supplies a non-global extra pattern', () => {
    const pattern = {
      kind: 'customerId' as const,
      label: 'customer_id',
      regex: /iter-user-\d+/,
    };
    const text = 'iter-user-1 iter-user-2';
    expect(scan(text, { extraPatterns: [pattern] }).customerIds).toBe(2);
  });
});

describe('span merging and shape', () => {
  it('merges overlapping matches into one span with no surviving fragment', () => {
    const overlapA = { kind: 'customerId' as const, label: 'part_a', regex: /abc/g };
    const overlapB = { kind: 'customerId' as const, label: 'part_b', regex: /bcd/g };
    const result = redact('abcdef', { extraPatterns: [overlapA, overlapB] });
    expect(result.counts.customerIds).toBe(1);
    expect(result.text).toBe('[REDACTED:part_a]ef');
    expect(result.spans).toHaveLength(1);
    for (const span of result.spans) {
      expect(Object.keys(span).sort()).toEqual(['end', 'kind', 'label', 'start']);
    }
  });
});

describe('scan parity and performance', () => {
  it('scan and redact report identical counts and adversarial inputs complete within budget', () => {
    const chunk = 'api_key=12345678901234567890123456789012 ';
    const repeated = chunk.repeat(Math.ceil(100_000 / chunk.length)).slice(0, 100_000);
    const startRepeated = performance.now();
    const scannedRepeated = scan(repeated);
    const redactedRepeated = redact(repeated);
    expect(performance.now() - startRepeated).toBeLessThan(5_000);
    expect(scannedRepeated).toEqual(redactedRepeated.counts);

    const base64Like = 'A'.repeat(100_000);
    const startBase64 = performance.now();
    scan(base64Like);
    expect(performance.now() - startBase64).toBeLessThan(2_000);

    const eyjLike = 'eyJ'.repeat(Math.ceil(100_000 / 3)).slice(0, 100_000);
    const startEyJ = performance.now();
    scan(eyjLike);
    expect(performance.now() - startEyJ).toBeLessThan(2_000);

    expect(PII_PATTERNS.length).toBeGreaterThan(0);
  });
});
