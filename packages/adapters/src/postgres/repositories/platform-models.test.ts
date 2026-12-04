// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { ModelRegistration } from '@ambrosio/app-platform';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import {
  PgLocalModelProfileRepository,
  PgModelOutputCacheRepository,
  PgModelRegistrationRepository,
  PgModelRunRepository,
  isLoopbackEndpoint,
} from './platform-models.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

const NO_TX = { __brand: 'Tx' } as Tx;

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe('model repositories without a database', () => {
  it('refuses to cache restricted output', async () => {
    const result = await new PgModelOutputCacheRepository().put(NO_TX, {
      job: 'summarize',
      provider: 'local',
      model: 'm',
      inputHash: `sha256:${'1'.repeat(64)}`,
      output: {},
      classification: 'restricted',
      expiresAt: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects a spend window that is not hours or days', async () => {
    const result = await new PgModelRunRepository().spentInWindow(NO_TX, 'summarize', '10m');
    expect(result.ok).toBe(false);
  });

  it('accepts loopback and socket endpoints only', () => {
    expect(isLoopbackEndpoint('http://127.0.0.1:11434')).toBe(true);
    expect(isLoopbackEndpoint('http://[::1]:8080/v1')).toBe(true);
    expect(isLoopbackEndpoint('unix:///var/run/model.sock')).toBe(true);
    expect(isLoopbackEndpoint('http://192.168.1.50')).toBe(false);
    expect(isLoopbackEndpoint('http://localhost:11434')).toBe(false);
    expect(isLoopbackEndpoint('unix:/var/run/model.sock')).toBe(false);
    expect(isLoopbackEndpoint('unix://')).toBe(false);
    expect(isLoopbackEndpoint('https://127.0.0.1')).toBe(false);
  });

  it('refuses a remote profile endpoint before SQL', async () => {
    const repository = new PgLocalModelProfileRepository(null as never);
    const result = await repository.upsert(
      NO_TX,
      {
        id: '00000000-0000-4000-8000-000000000001',
        profileKey: 'remote',
        modelId: 'm',
        family: 'f',
        runtime: 'ollama',
        locator: 'tag',
        endpointUri: 'http://192.168.1.50',
        weightsSha256: null,
        license: 'apache-2.0',
        licenseApproved: true,
        hardwareTier: 'gb_8_12',
        assignedTier: 'L1',
        allowedJobs: ['embed'],
      },
      'human_owner',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('fails closed on profile port reads instead of inventing stored values', async () => {
    const repository = new PgLocalModelProfileRepository(null as never);
    const result = await repository.list(NO_TX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('refuses a profile write from a caller other than the owner', async () => {
    const repository = new PgLocalModelProfileRepository(null as never);
    const result = await repository.upsert(
      NO_TX,
      {
        id: '00000000-0000-4000-8000-000000000001',
        profileKey: 'service-write',
        modelId: 'm',
        family: 'f',
        runtime: 'ollama',
        locator: 'tag',
        endpointUri: 'http://127.0.0.1:11434',
        weightsSha256: null,
        license: 'apache-2.0',
        licenseApproved: true,
        hardwareTier: 'gb_8_12',
        assignedTier: 'L1',
        allowedJobs: ['embed'],
      },
      'service',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });
});

describe.skipIf(!databaseUrl)('model repositories', () => {
  async function rolledBack<T>(
    fn: (tx: Tx, db: ReturnType<typeof createDatabase>['db']) => Promise<T>,
  ): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        throw new Rollback(await fn(tx, handle.db));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    } finally {
      await handle.close();
    }
    throw new Error('transaction did not roll back');
  }

  it('round-trips a cache entry and treats an expired entry as a miss', async () => {
    const cache = new PgModelOutputCacheRepository();
    const outcome = await rolledBack(async (tx) => {
      const base = {
        job: 'summarize',
        provider: 'local' as const,
        model: 'm',
        classification: 'internal' as const,
      };
      await cache.put(tx, { ...base, inputHash: 'hash-live', output: { a: 1 }, expiresAt: null });
      await cache.put(tx, {
        ...base,
        inputHash: 'hash-expired',
        output: { a: 2 },
        expiresAt: new Date('2000-01-01T00:00:00.000Z'),
      });
      return {
        live: await cache.get(tx, 'hash-live'),
        expired: await cache.get(tx, 'hash-expired'),
      };
    });
    expect(outcome.live.ok && outcome.live.value?.output).toEqual({ a: 1 });
    expect(outcome.expired.ok && outcome.expired.value).toBeNull();
  });

  it('sums recorded spend inside the window', async () => {
    const runs = new PgModelRunRepository();
    const outcome = await rolledBack(async (tx) => {
      for (const tokens of [10, 15]) {
        await runs.record(tx, {
          job: 'spend-test',
          provider: 'local',
          tier: 'L1',
          model: 'm',
          inputHash: `hash-${tokens}`,
          tokens,
          cost: 0.5,
          latencyMs: 3,
          cacheHit: false,
        });
      }
      return runs.spentInWindow(tx, 'spend-test', '24h');
    });
    expect(outcome.ok && outcome.value).toEqual({ tokens: 25, cost: 1 });
  });

  it('creates and lists a registration', async () => {
    const registration: ModelRegistration = {
      id: '00000000-0000-4000-8000-000000000009',
      kind: 'ollama',
      locator: 'llama3:8b',
      weightsSha256: null,
      family: { familyId: 'llama', kind: 'open_weight' },
      hardwareTier: 'gb_8_12',
      assignedTier: 'L1',
      licenseApproved: true,
      baseModel: 'llama3',
      licence: 'llama3-community',
      adapter: null,
      trainingDataProvenance: { source: 'none', classification: 'confidential' },
      classification: 'confidential',
    };
    const outcome = await rolledBack(async (tx) => {
      const repository = new PgModelRegistrationRepository(txOf(tx));
      const created = await repository.create(tx, registration);
      return { created, listed: await repository.list() };
    });
    expect(outcome.created.ok).toBe(true);
    expect(outcome.listed.ok && outcome.listed.value).toContainEqual(registration);
  });
});
