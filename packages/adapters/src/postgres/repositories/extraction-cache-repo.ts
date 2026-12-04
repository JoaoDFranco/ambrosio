// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL extraction cache on the ingest pool. The key holds the chunk hash, the extractor
 * profile and the schema version, so a changed extractor never reads another version's output. The
 * first writer of a key wins; a later put of the same key changes nothing.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { ExtractionCache, ExtractionCacheKey } from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { errOf, jsonbOf } from './repository-support.js';

const CHUNK_HASH = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkedKey(key: ExtractionCacheKey): Result<void> {
  if (!CHUNK_HASH.test(key.chunkSha256)) {
    return err(appError('validation_failed', 'the chunk hash must be 64 lowercase hex digits'));
  }
  if (key.extractorProfile.length === 0 || key.schemaVersion.length === 0) {
    return err(
      appError('validation_failed', 'the extractor profile and schema version are required'),
    );
  }
  return ok(undefined);
}

export class PgExtractionCacheRepository implements ExtractionCache {
  /**
   * The cached candidates of the key, or null on a miss. A stored result that does not have the
   * stored shape counts as a miss, so a damaged row is extracted again instead of trusted.
   */
  async get(tx: Tx, key: ExtractionCacheKey): Promise<Result<readonly unknown[] | null>> {
    const checked = checkedKey(key);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<{ result: unknown }>`
        SELECT c.result
        FROM work.extraction_cache c
        WHERE c.chunk_sha256 = ${key.chunkSha256}
          AND c.extractor_profile = ${key.extractorProfile}
          AND c.schema_version = ${key.schemaVersion}
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const stored = row.result;
      if (!isRecord(stored) || !Array.isArray(stored['candidates'])) {
        return ok(null);
      }
      return ok(stored['candidates'] as readonly unknown[]);
    } catch (error) {
      return errOf(error);
    }
  }

  async put(
    tx: Tx,
    key: ExtractionCacheKey,
    candidates: readonly unknown[],
  ): Promise<Result<void>> {
    const checked = checkedKey(key);
    if (!checked.ok) {
      return checked;
    }
    const encoded = jsonbOf<unknown>({ candidates });
    if (!encoded.ok) {
      return encoded;
    }
    try {
      await sql`
        INSERT INTO work.extraction_cache (chunk_sha256, extractor_profile, schema_version, result)
        VALUES (${key.chunkSha256}, ${key.extractorProfile}, ${key.schemaVersion}, ${encoded.value})
        ON CONFLICT (chunk_sha256, extractor_profile, schema_version) DO NOTHING
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
