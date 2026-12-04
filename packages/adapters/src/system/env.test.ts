// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';

import { BASE_ENV_ALLOWLIST, buildMinimalEnv, DENIED_ENV_KEYS, readAmbrosioEnv } from './env.js';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('buildMinimalEnv', () => {
  it('copies only the allowlisted parent keys and omits LLM API keys', () => {
    process.env['PATH'] = '/usr/bin';
    process.env['HOME'] = '/home/test';
    process.env['OPENAI_API_KEY'] = 'sk-parent-secret';
    process.env['SECRET_TOKEN'] = 'hidden';

    const result = buildMinimalEnv({ CUSTOM: 'value' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/test',
      CUSTOM: 'value',
    });
    expect(result.value['OPENAI_API_KEY']).toBeUndefined();
    for (const key of BASE_ENV_ALLOWLIST) {
      if (ORIGINAL_ENV[key] !== undefined && key !== 'PATH' && key !== 'HOME') {
        expect(result.value[key]).toBe(ORIGINAL_ENV[key]);
      }
    }
  });

  it('rejects denied keys in extras before spawning a child', () => {
    for (const key of DENIED_ENV_KEYS) {
      const result = buildMinimalEnv({ [key]: 'secret-value' });
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('forbidden');
    }
  });
});

describe('readAmbrosioEnv', () => {
  it('returns defaults when optional variables are unset', () => {
    delete process.env['AMBROSIO_HOME'];
    delete process.env['AMBROSIO_DEV'];
    delete process.env['AMBROSIO_TEST_DATABASE_URL'];
    delete process.env['LOG_LEVEL'];
    delete process.env['NODE_ENV'];

    const result = readAmbrosioEnv();
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.ambrosioDev).toBe(false);
    expect(result.value.logLevel).toBe('info');
    expect(result.value.nodeEnv).toBe('development');
    expect(result.value.testDatabaseUrl).toBeUndefined();
  });

  it('returns validation_failed for invalid known values', () => {
    process.env['LOG_LEVEL'] = 'verbose';
    const logResult = readAmbrosioEnv();
    expect(logResult.ok).toBe(false);
    if (logResult.ok) {
      return;
    }
    expect(logResult.error.code).toBe('validation_failed');

    delete process.env['LOG_LEVEL'];
    process.env['AMBROSIO_DEV'] = 'maybe';
    const devResult = readAmbrosioEnv();
    expect(devResult.ok).toBe(false);
    if (devResult.ok) {
      return;
    }
    expect(devResult.error.code).toBe('validation_failed');
  });
});
