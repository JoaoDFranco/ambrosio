// SPDX-License-Identifier: Apache-2.0
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';

import type { Database } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import { PgPackInstallRepository } from './packs.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

function install(overrides: Partial<Parameters<PgPackInstallRepository['insert']>[1]> = {}) {
  return {
    packId: 'repo-test-pack',
    version: '1.0.0',
    source: 'packs/repo-test-pack',
    declaredHash: HASH_A,
    computedHash: HASH_A,
    ...overrides,
  };
}

describe('PgPackInstallRepository without a database', () => {
  it('refuses locked keys on a layer other than core or org before any SQL runs', async () => {
    const repository = new PgPackInstallRepository({} as Kysely<Database>);
    const result = await repository.insert(
      WORKSPACE,
      install({ layer: 'team', lockedKeys: ['a.b'] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('PgPackInstallRepository', () => {
  it('returns null for a pack version that is not installed', async () => {
    const found = await rolledBackAs('app', (tx) =>
      new PgPackInstallRepository(txOf(tx)).findByPackAndVersion(
        WORKSPACE,
        'missing-pack',
        '1.0.0',
      ),
    );
    expect(found).toEqual({ ok: true, value: null });
  });

  it('stores an install untrusted and reads it back', async () => {
    const found = await rolledBackAs('app', async (tx) => {
      const repository = new PgPackInstallRepository(txOf(tx));
      await repository.insert(WORKSPACE, install());
      return repository.findByPackAndVersion(WORKSPACE, 'repo-test-pack', '1.0.0');
    });
    expect(found.ok && found.value?.contentHash).toBe(HASH_A);
    expect(found.ok && found.value?.trusted).toBe(false);
    expect(found.ok && found.value?.source).toBe('packs/repo-test-pack');
  });

  it('treats a second insert with the same hash as a no-op success', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const repository = new PgPackInstallRepository(txOf(tx));
      const first = await repository.insert(WORKSPACE, install());
      const second = await repository.insert(WORKSPACE, install({ source: 'elsewhere' }));
      return {
        first,
        second,
        row: await repository.findByPackAndVersion(WORKSPACE, 'repo-test-pack', '1.0.0'),
      };
    });
    expect(outcome.first.ok).toBe(true);
    expect(outcome.second.ok).toBe(true);
    expect(outcome.row.ok && outcome.row.value?.source).toBe('packs/repo-test-pack');
  });

  it('refuses a different hash for an installed version and keeps the stored hash', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const repository = new PgPackInstallRepository(txOf(tx));
      await repository.insert(WORKSPACE, install());
      const second = await repository.insert(WORKSPACE, install({ computedHash: HASH_B }));
      return {
        second,
        row: await repository.findByPackAndVersion(WORKSPACE, 'repo-test-pack', '1.0.0'),
      };
    });
    expect(!outcome.second.ok && outcome.second.error.code).toBe('conflict');
    expect(outcome.row.ok && outcome.row.value?.contentHash).toBe(HASH_A);
  });

  it('keeps locked keys on core and org layers only', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const repository = new PgPackInstallRepository(txOf(tx));
      const org = await repository.insert(
        WORKSPACE,
        install({ packId: 'org-locked', layer: 'org', lockedKeys: ['policy.one'] }),
      );
      const personal = await repository.insert(
        WORKSPACE,
        install({ packId: 'personal-locked', layer: 'personal', lockedKeys: ['policy.one'] }),
      );
      return { org, personal };
    });
    expect(outcome.org.ok).toBe(true);
    expect(!outcome.personal.ok && outcome.personal.error.code).toBe('invariant_violated');
  });

  it('marks a pack trusted only against the hash that was read', async () => {
    const trustedAt = new Date('2030-01-01T00:00:00.000Z');
    const outcome = await rolledBackAs('app', async (tx) => {
      const repository = new PgPackInstallRepository(txOf(tx));
      await repository.insert(WORKSPACE, install());
      const stale = await repository.setTrusted(
        WORKSPACE,
        'repo-test-pack',
        '1.0.0',
        HASH_B,
        'owner',
        trustedAt,
      );
      const afterStale = await repository.findByPackAndVersion(
        WORKSPACE,
        'repo-test-pack',
        '1.0.0',
      );
      const trusted = await repository.setTrusted(
        WORKSPACE,
        'repo-test-pack',
        '1.0.0',
        HASH_A,
        'owner',
        trustedAt,
      );
      const afterTrust = await repository.findByPackAndVersion(
        WORKSPACE,
        'repo-test-pack',
        '1.0.0',
      );
      const missing = await repository.setTrusted(
        WORKSPACE,
        'no-such-pack',
        '1.0.0',
        HASH_A,
        'owner',
        trustedAt,
      );
      return { stale, afterStale, trusted, afterTrust, missing };
    });
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('stale');
    expect(outcome.afterStale.ok && outcome.afterStale.value?.trusted).toBe(false);
    expect(outcome.trusted.ok).toBe(true);
    expect(outcome.afterTrust.ok && outcome.afterTrust.value?.trusted).toBe(true);
    expect(outcome.afterTrust.ok && outcome.afterTrust.value?.trustedBy).toBe('owner');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });
});
