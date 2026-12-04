// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError } from '@ambrosio/kernel';

import { SecretValue } from './keychain.js';
import {
  REDACTED_PLACEHOLDER,
  createSecretRedactor,
  redactDeep,
  redactError,
  redactText,
} from './redact.js';

describe('redactText', () => {
  it('removes GitHub, Slack, AWS, JWT, Bearer and PEM samples and keeps surrounding text', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
    const sample = [
      'before',
      'ghp_1234567890123456789012345678901234567890',
      'xoxb-1234567890-1234567890123-abcdefghijklmnopqrstuvwx',
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart',
      'Bearer abcdefgh12345678',
      pem,
      'after',
    ].join(' ');

    const redacted = redactText(sample);
    expect(redacted).toContain('before');
    expect(redacted).toContain('after');
    expect(redacted).not.toContain('ghp_');
    expect(redacted).not.toContain('xoxb-');
    expect(redacted).not.toContain('AKIA');
    expect(redacted).not.toContain('eyJhbGci');
    expect(redacted).not.toContain('abcdefgh12345678');
    expect(redacted).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(redacted.split(REDACTED_PLACEHOLDER).length).toBeGreaterThan(2);
  });

  it('removes GitHub user-to-server tokens, Basic credentials and key=value assignments', () => {
    const sample = [
      'ghu_abcdefghijklmnopqrstuvwxyz0123456789',
      'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'password=hunter2hunter2',
      'api_key: "abcdef1234567890"',
    ].join(' | ');

    const redacted = redactText(sample);
    expect(redacted).not.toContain('ghu_');
    expect(redacted).not.toContain('dXNlcjpwYXNzd29yZA');
    expect(redacted).not.toContain('hunter2hunter2');
    expect(redacted).not.toContain('abcdef1234567890');
  });

  it('keeps prose that mentions Basic authentication', () => {
    const prose = 'Basic authentication required; Basic Authentication is disabled.';
    expect(redactText(prose)).toBe(prose);
  });

  it('scrubs a remembered value whole even when part of it looks like a token', () => {
    const known = 'opaque-prefix-ghu_abcdefghijklmnop';
    expect(redactText(`before ${known} after`, [known])).toBe(
      `before ${REDACTED_PLACEHOLDER} after`,
    );
  });
});

describe('redactDeep', () => {
  it('redacts sensitive keys in nested objects, handles cycles and does not mutate input', () => {
    const input: Record<string, unknown> = {
      note: 'visible',
      nested: { apiKey: 'secret-value-12345678', ok: true },
    };
    input['self'] = input;

    const copy = redactDeep(input) as Record<string, unknown>;
    expect(input.nested).toEqual({ apiKey: 'secret-value-12345678', ok: true });
    expect((copy.nested as Record<string, unknown>)['apiKey']).toBe(REDACTED_PLACEHOLDER);
    expect((copy.nested as Record<string, unknown>)['ok']).toBe(true);
    expect(copy['self']).toBe(copy);
  });

  it('redacts snake_case, kebab-case and camelCase credential keys and keeps ordinary keys', () => {
    const copy = redactDeep({
      api_key: 'v1',
      'X-Api-Key': 'v2',
      sessionToken: 'v3',
      client_secret: 'v4',
      db_passwd: 'v5',
      Cookie: 'v6',
      tokenCount: 7,
      name: 'visible',
    }) as Record<string, unknown>;

    for (const key of ['api_key', 'X-Api-Key', 'sessionToken', 'client_secret', 'db_passwd']) {
      expect(copy[key]).toBe(REDACTED_PLACEHOLDER);
    }
    expect(copy['Cookie']).toBe(REDACTED_PLACEHOLDER);
    expect(copy['tokenCount']).toBe(7);
    expect(copy['name']).toBe('visible');
  });
});

describe('createSecretRedactor', () => {
  it('scrubs a remembered secret with no recognisable pattern from later text and from redactError output', () => {
    const redactor = createSecretRedactor();
    const opaque = new SecretValue('qxyzzqxyzzqxyzzqxy');
    redactor.remember(opaque);

    const text = redactor.redact(`prefix qxyzzqxyzzqxyzzqxy suffix`);
    expect(text).toBe(`prefix ${REDACTED_PLACEHOLDER} suffix`);

    const error = appError('external_failed', 'failure qxyzzqxyzzqxyzzqxy', {
      note: 'qxyzzqxyzzqxyzzqxy',
    });
    expect(redactor.redact(error.message)).not.toContain('qxyzzqxyzzqxyzzqxy');
    const safe = redactError(error, [opaque.reveal()]);
    expect(safe.message).not.toContain('qxyzzqxyzzqxyzzqxy');
    expect(JSON.stringify(safe.details)).not.toContain('qxyzzqxyzzqxyzzqxy');
  });
});

describe('redactError', () => {
  it('never leaves a credential embedded in details or cause in the returned error', () => {
    const token = 'ghp_1234567890123456789012345678901234567890';
    const error = appError(
      'external_failed',
      `upstream failed with ${token}`,
      { authorization: `Bearer ${token}` },
      new Error(`cause mentions ${token}`),
    );
    const safe = redactError(error);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('ghp_');
  });

  it('redacts sensitive keys and remembered values inside a plain-object cause', () => {
    const error = appError('external_failed', 'upstream failed', undefined, {
      password: 'plainpassword',
      nested: { note: 'qxyzzqxyzzqxyzzqxy' },
    });
    const safe = redactError(error, ['qxyzzqxyzzqxyzzqxy']);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain('plainpassword');
    expect(serialized).not.toContain('qxyzzqxyzzqxyzzqxy');
  });
});
