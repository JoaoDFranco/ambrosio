// SPDX-License-Identifier: Apache-2.0
import type { CatalogueRow, StoredAgentInstallRow } from '@ambrosio/app-blueprints';
import { describe, expect, it } from 'vitest';

import { PgAgentInstallRepository, PgCatalogueRepository } from './agents.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function install(
  n: number,
  version: string,
  overrides: Partial<StoredAgentInstallRow> = {},
): StoredAgentInstallRow {
  return {
    id: uuid(n),
    agentKey: 'repo-test-agent',
    version,
    source: 'git',
    sourceRef: 'https://example.com/agents.git#abc',
    contentHash: HASH_A,
    status: 'trial',
    scriptsTrusted: false,
    permissionsGranted: { network: false, shell: ['rg'], mcp: [], scripts: [] },
    pinned: false,
    installedAt: `2030-01-0${n}T00:00:00.000Z`,
    ...overrides,
  };
}

function catalogue(n: number, overrides: Partial<CatalogueRow> = {}): CatalogueRow {
  return {
    id: uuid(n),
    name: `catalogue-${n}`,
    kind: 'team',
    url: `https://example.com/catalogue-${n}.git`,
    pinnedRef: 'a'.repeat(40),
    lastSyncedAt: null,
    updatedAt: '2030-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgAgentInstallRepository', () => {
  const agents = new PgAgentInstallRepository();

  it('stores an install on trial with scripts off and reads it back', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      return agents.get(tx, 'repo-test-agent', '1.0.0');
    });
    expect(read).toEqual({ ok: true, value: install(1, '1.0.0') });
  });

  it('refuses a new install that is already trusted, pinned or has scripts on', async () => {
    const outcome = await rolledBackAs('app', async (tx) => ({
      trusted: await agents.insert(tx, install(1, '1.0.0', { status: 'trusted' })),
      pinned: await agents.insert(tx, install(2, '1.0.0', { pinned: true })),
      scripts: await agents.insert(tx, install(3, '1.0.0', { scriptsTrusted: true })),
      noSource: await agents.insert(tx, install(4, '1.0.0', { sourceRef: ' ' })),
    }));
    for (const result of Object.values(outcome)) {
      expect(!result.ok && result.error.code).toBe('validation_failed');
    }
  });

  it('treats the same version and hash as a no-op and a different hash as a conflict', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      const same = await agents.insert(tx, install(2, '1.0.0'));
      const different = await agents.insert(tx, install(3, '1.0.0', { contentHash: HASH_B }));
      return { same, different, versions: await agents.listVersions(tx, 'repo-test-agent') };
    });
    expect(outcome.same.ok).toBe(true);
    expect(!outcome.different.ok && outcome.different.error.code).toBe('conflict');
    expect(outcome.versions.ok && outcome.versions.value).toHaveLength(1);
  });

  it('returns the pinned version, else the newest install, when no version is named', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      await agents.insert(tx, install(2, '2.0.0'));
      const newest = await agents.get(tx, 'repo-test-agent');
      await agents.setPinnedVersion(tx, 'repo-test-agent', '1.0.0');
      const pinned = await agents.get(tx, 'repo-test-agent');
      const missing = await agents.get(tx, 'no-such-agent');
      return { newest, pinned, missing };
    });
    expect(outcome.newest.ok && outcome.newest.value?.version).toBe('2.0.0');
    expect(outcome.pinned.ok && outcome.pinned.value?.version).toBe('1.0.0');
    expect(outcome.missing).toEqual({ ok: true, value: null });
  });

  it('keeps one pinned version per agent and refuses to pin an unknown version', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      await agents.insert(tx, install(2, '2.0.0'));
      await agents.setPinnedVersion(tx, 'repo-test-agent', '1.0.0');
      await agents.setPinnedVersion(tx, 'repo-test-agent', '2.0.0');
      const unknown = await agents.setPinnedVersion(tx, 'repo-test-agent', '9.9.9');
      const versions = await agents.listVersions(tx, 'repo-test-agent');
      return { unknown, versions };
    });
    expect(!outcome.unknown.ok && outcome.unknown.error.code).toBe('not_found');
    const pinned = outcome.versions.ok
      ? outcome.versions.value.filter((row) => row.pinned).map((row) => row.version)
      : [];
    expect(pinned).toEqual(['2.0.0']);
  });

  it('trusts scripts only on a trusted agent and switches them off when trust is withdrawn', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      const early = await agents.updateTrustState(tx, 'repo-test-agent', '1.0.0', {
        scriptsTrusted: true,
      });
      const trust = await agents.updateTrustState(tx, 'repo-test-agent', '1.0.0', {
        status: 'trusted',
        scriptsTrusted: true,
      });
      const trusted = await agents.get(tx, 'repo-test-agent', '1.0.0');
      const disable = await agents.updateTrustState(tx, 'repo-test-agent', '1.0.0', {
        status: 'disabled',
      });
      const disabled = await agents.get(tx, 'repo-test-agent', '1.0.0');
      const missing = await agents.updateTrustState(tx, 'no-such-agent', '1.0.0', {
        status: 'trusted',
      });
      return { early, trust, trusted, disable, disabled, missing };
    });
    expect(!outcome.early.ok && outcome.early.error.code).toBe('precondition_failed');
    expect(outcome.trust.ok).toBe(true);
    expect(outcome.trusted.ok && outcome.trusted.value?.scriptsTrusted).toBe(true);
    expect(outcome.disable.ok).toBe(true);
    expect(outcome.disabled.ok && outcome.disabled.value?.scriptsTrusted).toBe(false);
    expect(outcome.disabled.ok && outcome.disabled.value?.status).toBe('disabled');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('lists one entry per agent with the pinned version first and pages by key', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await agents.insert(tx, install(1, '1.0.0'));
      await agents.insert(tx, install(2, '2.0.0'));
      await agents.insert(tx, install(3, '1.0.0', { agentKey: 'repo-test-agent-b' }));
      await agents.setPinnedVersion(tx, 'repo-test-agent', '1.0.0');
      const all = await agents.list(tx, {});
      const first = await agents.list(tx, { limit: 1 });
      const bad = await agents.list(tx, { cursor: '!!' });
      return { all, first, bad };
    });
    const mine = outcome.all.ok
      ? outcome.all.value.items.filter((i) => i.key.startsWith('repo-test-agent'))
      : [];
    expect(mine.map((i) => [i.key, i.version, i.trust])).toEqual([
      ['repo-test-agent', '1.0.0', 'trial'],
      ['repo-test-agent-b', '1.0.0', 'trial'],
    ]);
    expect(outcome.first.ok && outcome.first.value.items).toHaveLength(1);
    expect(outcome.first.ok && outcome.first.value.nextCursor).not.toBeNull();
    expect(!outcome.bad.ok && outcome.bad.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgCatalogueRepository', () => {
  const catalogues = new PgCatalogueRepository();

  it('registers a catalogue and reads it back by id', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await catalogues.insert(tx, catalogue(1));
      return catalogues.get(tx, uuid(1));
    });
    const value = read.ok ? read.value : null;
    expect(value?.url).toBe('https://example.com/catalogue-1.git');
    expect(value?.kind).toBe('team');
    expect(value?.pinnedRef).toBe('a'.repeat(40));
    expect(value?.lastSyncedAt).toBeNull();
  });

  it('returns null for an unknown catalogue', async () => {
    const read = await rolledBackAs('app', (tx) => catalogues.get(tx, uuid(404)));
    expect(read).toEqual({ ok: true, value: null });
  });

  it('refuses a second catalogue with the same url', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await catalogues.insert(tx, catalogue(1));
      return catalogues.insert(tx, catalogue(2, { url: catalogue(1).url }));
    });
    expect(!outcome.ok && outcome.error.code).toBe('conflict');
  });

  it('records the time of the last sync and refuses an unknown catalogue', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await catalogues.insert(tx, catalogue(1));
      const synced = await catalogues.updateSync(tx, uuid(1), {
        lastSyncedAt: '2030-02-01T00:00:00.000Z',
      });
      const missing = await catalogues.updateSync(tx, uuid(404), {
        lastSyncedAt: '2030-02-01T00:00:00.000Z',
      });
      return { synced, missing, read: await catalogues.get(tx, uuid(1)) };
    });
    expect(outcome.synced.ok).toBe(true);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.read.ok && outcome.read.value?.lastSyncedAt).toBe('2030-02-01T00:00:00.000Z');
  });

  it('lists catalogues by url with a cursor', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await catalogues.insert(tx, catalogue(1));
      await catalogues.insert(tx, catalogue(2));
      const first = await catalogues.list(tx, { limit: 1 });
      const all = await catalogues.list(tx, {});
      return { first, all };
    });
    expect(outcome.first.ok && outcome.first.value.nextCursor).not.toBeNull();
    const urls = outcome.all.ok ? outcome.all.value.items.map((c) => c.url) : [];
    expect(urls).toEqual([...urls].sort());
    expect(urls).toContain('https://example.com/catalogue-2.git');
  });
});
