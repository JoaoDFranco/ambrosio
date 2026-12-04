// SPDX-License-Identifier: Apache-2.0
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';
import type { DestinationStream } from 'pino';

import { SECRET_PATTERNS, createLogger, redactSecrets } from './logger.js';

function captureLogs(run: (destination: DestinationStream) => void): string[] {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback): void {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      callback();
    },
  });
  run(destination);
  return lines;
}

describe('createLogger', () => {
  it('redacts sensitive field keys and token-like message substrings', () => {
    const lines = captureLogs((destination) => {
      const logger = createLogger({ level: 'info', destination });
      logger.info('saw ghp_abcdefghijklmnopqrstuvwxyz1234567890', { token: 'secret-value' });
    });

    expect(lines.length).toBeGreaterThan(0);
    const payload = lines.join('');
    expect(payload).toContain('[REDACTED]');
    expect(payload).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234567890');
    expect(payload).not.toContain('secret-value');
  });

  it('merges child fields and filters debug below the configured level', () => {
    const lines = captureLogs((destination) => {
      const logger = createLogger({ level: 'info', destination, base: { scope: 'root' } });
      const child = logger.child({ step: 'child-step' });
      child.debug('debug line');
      child.info('info line');
    });

    const payload = lines.join('');
    expect(payload).not.toContain('debug line');
    expect(payload).toContain('info line');
    expect(payload).toContain('child-step');
    expect(payload).toContain('root');
  });
});

describe('redactSecrets', () => {
  it('scrubs bearer tokens in arbitrary strings', () => {
    const redacted = redactSecrets('Authorization: Bearer abcdefghijklmnop');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).not.toContain('abcdefghijklmnop');
  });

  it('scrubs modern OpenAI and Anthropic sk- key shapes', () => {
    const openAi = redactSecrets('key=sk-proj-AbCdEf1234567890abcdefghij');
    expect(openAi).not.toContain('sk-proj-AbCdEf');
    expect(openAi).toContain('[REDACTED]');

    const anthropic = redactSecrets('key=sk-ant-api03-xyzabcdefghijklmnop');
    expect(anthropic).not.toContain('sk-ant-api03');
    expect(anthropic).toContain('[REDACTED]');
  });
});

describe('createLogger key redaction', () => {
  it('redacts mixed-case and deeply nested sensitive keys', () => {
    const lines = captureLogs((destination) => {
      const logger = createLogger({ level: 'info', destination });
      logger.info('nested', {
        request: {
          headers: {
            APIKey: 'deep-secret',
            cookie: 'session=abc',
          },
        },
        approval_token: 'tok-value',
      });
    });

    const payload = lines.join('');
    expect(payload).not.toContain('deep-secret');
    expect(payload).not.toContain('session=abc');
    expect(payload).not.toContain('tok-value');
    expect(payload).toContain('[REDACTED]');
  });

  it('redacts separator variants such as api_key, x-api-key, set-cookie and db_password', () => {
    const lines = captureLogs((destination) => {
      const logger = createLogger({ level: 'info', destination });
      logger.info('variants', {
        api_key: 'value-one',
        'x-api-key': 'value-two',
        'set-cookie': 'value-three',
        db_password: 'value-four',
      });
    });

    const payload = lines.join('');
    for (const raw of ['value-one', 'value-two', 'value-three', 'value-four']) {
      expect(payload).not.toContain(raw);
    }
  });
});

describe('SECRET_PATTERNS', () => {
  it('matches sk- API keys and --token= arguments on its own', () => {
    const matches = (text: string): boolean =>
      SECRET_PATTERNS.some((pattern) =>
        new RegExp(pattern.regex.source, pattern.regex.flags).test(text),
      );
    expect(matches('sk-ant-api03-xyzabcdefghijklmnop')).toBe(true);
    expect(matches('cli --token=abc123')).toBe(true);
    expect(redactSecrets('cli --token=abc123 run')).not.toContain('abc123');
  });
});
