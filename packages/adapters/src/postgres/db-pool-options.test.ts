// SPDX-License-Identifier: Apache-2.0
import type { PoolConfig } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({ configs: [] as unknown[] }));

vi.mock('pg', () => ({
  Pool: class RecordingPool {
    constructor(config: unknown) {
      recorded.configs.push(config);
    }

    on(): this {
      return this;
    }

    connect(): Promise<never> {
      return Promise.reject(new Error('the recording pool never connects'));
    }

    end(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

import { createDatabase, DEFAULT_POOL_WAIT_TIMEOUT_MS } from './db.js';

const connectionString = 'postgres://ambrosio_app:pw@127.0.0.1:5432/ambrosio_test';

function lastConfig(): PoolConfig {
  const config = recorded.configs.at(-1);
  expect(config).toBeDefined();
  return config as PoolConfig;
}

describe('createDatabase pool options', () => {
  beforeEach(() => {
    recorded.configs.length = 0;
  });

  it('bounds the wait for a free pooled connection by default', () => {
    createDatabase({ connectionString });
    expect(lastConfig().connectionTimeoutMillis).toBe(DEFAULT_POOL_WAIT_TIMEOUT_MS);
  });

  it('passes an explicit pool wait timeout to the driver', () => {
    createDatabase({ connectionString, poolWaitTimeoutMs: 250 });
    expect(lastConfig().connectionTimeoutMillis).toBe(250);
  });

  it('rejects a pool wait timeout that is not a positive integer', () => {
    for (const poolWaitTimeoutMs of [0, -1, 1.5, Number.NaN]) {
      expect(() => createDatabase({ connectionString, poolWaitTimeoutMs })).toThrow(
        'poolWaitTimeoutMs must be a positive integer',
      );
    }
  });

  it('still applies the statement timeout and pool size next to the wait bound', () => {
    createDatabase({
      connectionString,
      maxConnections: 3,
      statementTimeoutMs: 1_234,
      applicationName: 'ambrosio:test',
    });
    const config = lastConfig();
    expect(config.max).toBe(3);
    expect(config.statement_timeout).toBe(1_234);
    expect(config.application_name).toBe('ambrosio:test');
  });
});
