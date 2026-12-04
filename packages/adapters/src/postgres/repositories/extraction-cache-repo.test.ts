// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { PgExtractionCacheRepository } from './extraction-cache-repo.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;

let counter = 0;

function keyOf(): { chunkSha256: string; extractorProfile: string; schemaVersion: string } {
  counter += 1;
  return {
    chunkSha256: counter.toString(16).padStart(64, '0'),
    extractorProfile: 'profile-a',
    schemaVersion: 'v2',
  };
}

describe('PgExtractionCacheRepository argument checks', () => {
  it('refuses a chunk hash that is not a lowercase sha256 digest', async () => {
    const cache = new PgExtractionCacheRepository();
    const result = await cache.put(
      NO_TX,
      { chunkSha256: 'ABC', extractorProfile: 'p', schemaVersion: 'v2' },
      [],
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgExtractionCacheRepository', () => {
  it('serves a stored result to a new repository instance and misses for another profile', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'ingest');
      const key = keyOf();
      await new PgExtractionCacheRepository().put(tx, key, [{ statement: 'refunds take 30 days' }]);
      const hit = await new PgExtractionCacheRepository().get(tx, key);
      const miss = await new PgExtractionCacheRepository().get(tx, {
        ...key,
        extractorProfile: 'profile-b',
      });
      return { hit, miss };
    });
    expect(seen.hit.ok && seen.hit.value).toEqual([{ statement: 'refunds take 30 days' }]);
    expect(seen.miss.ok && seen.miss.value).toBeNull();
  });

  it('keeps the first writer when a second put arrives for the same key', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'ingest');
      const key = keyOf();
      const cache = new PgExtractionCacheRepository();
      const first = await cache.put(tx, key, [{ statement: 'first' }]);
      const second = await cache.put(tx, key, [{ statement: 'second' }]);
      const stored = await cache.get(tx, key);
      const rows = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM work.extraction_cache WHERE chunk_sha256 = ${key.chunkSha256}
      `.execute(txOf(tx));
      return { first, second, stored, rows: rows.rows[0]?.count };
    });
    expect(seen.first.ok && seen.second.ok).toBe(true);
    expect(seen.stored.ok && seen.stored.value).toEqual([{ statement: 'first' }]);
    expect(seen.rows).toBe(1);
  });

  it('serves a cached empty candidate list as a hit', async () => {
    const hit = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'ingest');
      const key = keyOf();
      const cache = new PgExtractionCacheRepository();
      await cache.put(tx, key, []);
      return cache.get(tx, key);
    });
    expect(hit.ok && hit.value).toEqual([]);
  });
});
