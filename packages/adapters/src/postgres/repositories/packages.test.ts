// SPDX-License-Identifier: Apache-2.0
import type { PackageRow } from '@ambrosio/app-blueprints';
import type { PackageManifestV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { PgPackageManifestRepository } from './packages.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const KEY = 'core/repo-test-package';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function manifestFor(
  version: string,
  overrides: Partial<PackageManifestV2> = {},
): PackageManifestV2 {
  return {
    apiVersion: 'ambrosio/v2',
    kind: 'AgentPackage',
    key: KEY,
    version,
    description: 'Challenges a claim with cited counter-evidence.',
    license: 'Apache-2.0',
    category: 'Debater/Refuter',
    writingStandard: 'ASD-STE100',
    preferredModelRole: 'opus_max',
    featureTags: ['feature:debate'],
    repoTags: ['repo:example/service'],
    requiredPorts: ['KnowledgePort'],
    storageScope: 'brain',
    brainIngest: 'full',
    spec: {
      lane: 'interactive',
      modelClass: 'reviewer',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: 'instructions.md',
      skills: [],
      rubrics: [],
      context: { knowledgeFlavours: [], scope: 'none', maxTokens: 8000 },
      tools: { shell: { allow: [], deny: [] }, mcp: [], network: false },
      inputs: { schema: 'schemas/in.json' },
      outputs: [{ path: 'out.md', schema: 'schemas/out.json' }],
      budgets: { maxTurns: 10, timeoutSec: 300 },
      evals: '',
    },
    ...overrides,
  };
}

function row(n: number, version: string, overrides: Partial<PackageManifestV2> = {}): PackageRow {
  return {
    id: uuid(n),
    key: KEY,
    version,
    manifest: manifestFor(version, overrides),
    quarantineStatus: 'verified',
    installScriptSha256: null,
    activated: true,
    source: 'import',
  };
}

const enabled = databaseTestsConfigured();

describe.skipIf(!enabled)('PgPackageManifestRepository', () => {
  const packages = new PgPackageManifestRepository();

  it('stores a package quarantined and inactive whatever the input says', async () => {
    const read = await rolledBackAs('review', async (tx) => {
      await packages.upsert(tx, row(1, '1.0.0'));
      return packages.get(tx, KEY, '1.0.0');
    });
    const value = read.ok ? read.value : null;
    expect(value?.quarantineStatus).toBe('quarantined');
    expect(value?.activated).toBe(false);
    expect(value?.manifest).toEqual(manifestFor('1.0.0'));
    expect(value?.source).toBe('import');
  });

  it('treats the same manifest again as a no-op and a changed manifest under the same version as a conflict', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await packages.upsertByHash(tx, row(1, '1.0.0'));
      const again = await packages.upsertByHash(tx, row(2, '1.0.0'));
      const changed = await packages.upsertByHash(
        tx,
        row(3, '1.0.0', { description: 'Another text.' }),
      );
      return { again, changed, list: await packages.list(tx, {}) };
    });
    expect(outcome.again.ok).toBe(true);
    expect(!outcome.changed.ok && outcome.changed.error.code).toBe('conflict');
    expect(outcome.list.ok && outcome.list.value.filter((p) => p.key === KEY)).toHaveLength(1);
  });

  it('refuses a sidecar package that ingests its full content', async () => {
    const result = await rolledBackAs('review', (tx) =>
      packages.upsert(
        tx,
        row(1, '1.0.0', { storageScope: 'external_sidecar', brainIngest: 'full' }),
      ),
    );
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });

  it('refuses a row whose key or version differs from its manifest', async () => {
    const result = await rolledBackAs('review', (tx) =>
      packages.upsert(tx, { ...row(1, '1.0.0'), version: '1.0.1' }),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns the highest version by semantic order when none is named', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await packages.upsert(tx, row(1, '1.9.0'));
      await packages.upsert(tx, row(2, '1.10.0'));
      return { newest: await packages.get(tx, KEY), missing: await packages.get(tx, 'core/none') };
    });
    expect(outcome.newest.ok && outcome.newest.value?.version).toBe('1.10.0');
    expect(outcome.missing).toEqual({ ok: true, value: null });
  });

  it('clears or rejects a quarantined package once and keeps the first decision', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await packages.upsert(tx, row(1, '1.0.0'));
      await packages.upsert(tx, row(2, '2.0.0'));
      const clear = await packages.setStatus(tx, uuid(1), 'verified');
      const clearAgain = await packages.setStatus(tx, uuid(1), 'verified');
      const flip = await packages.setStatus(tx, uuid(1), 'blocked');
      const reject = await packages.setStatus(tx, uuid(2), 'blocked');
      const missing = await packages.setStatus(tx, uuid(404), 'verified');
      const first = await packages.get(tx, KEY, '1.0.0');
      const second = await packages.get(tx, KEY, '2.0.0');
      return { clear, clearAgain, flip, reject, missing, first, second };
    });
    expect(outcome.clear.ok).toBe(true);
    expect(outcome.clearAgain.ok).toBe(true);
    expect(!outcome.flip.ok && outcome.flip.error.code).toBe('conflict');
    expect(outcome.reject.ok).toBe(true);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.first.ok && outcome.first.value?.quarantineStatus).toBe('verified');
    expect(outcome.second.ok && outcome.second.value?.quarantineStatus).toBe('blocked');
  });

  it('activates only a cleared package and can always deactivate', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await packages.upsert(tx, row(1, '1.0.0'));
      const early = await packages.setActivated(tx, uuid(1), true);
      await packages.setStatus(tx, uuid(1), 'verified');
      const activate = await packages.setActivated(tx, uuid(1), true);
      const active = await packages.get(tx, KEY, '1.0.0');
      const deactivate = await packages.setActivated(tx, uuid(1), false);
      const inactive = await packages.get(tx, KEY, '1.0.0');
      const missing = await packages.setActivated(tx, uuid(404), false);
      return { early, activate, active, deactivate, inactive, missing };
    });
    expect(!outcome.early.ok && outcome.early.error.code).toBe('precondition_failed');
    expect(outcome.activate.ok).toBe(true);
    expect(outcome.active.ok && outcome.active.value?.activated).toBe(true);
    expect(outcome.deactivate.ok).toBe(true);
    expect(outcome.inactive.ok && outcome.inactive.value?.activated).toBe(false);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('filters by category, tags, gate status and text', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await packages.upsert(tx, row(1, '1.0.0'));
      await packages.upsert(tx, {
        ...row(2, '1.0.0'),
        key: 'core/other-package',
        manifest: {
          ...manifestFor('1.0.0'),
          key: 'core/other-package',
          category: 'Reviewer',
          featureTags: ['feature:review'],
          repoTags: [],
          description: 'Looks at 100% of the diff',
        },
      });
      await packages.setStatus(tx, uuid(1), 'verified');
      const keys = async (filter: Parameters<PgPackageManifestRepository['list']>[1]) => {
        const result = await packages.list(tx, filter);
        return result.ok
          ? result.value.map((p) => p.key).filter((k) => k.startsWith('core/'))
          : ['error'];
      };
      return {
        category: await keys({ category: 'Reviewer' }),
        feature: await keys({ featureTag: 'feature:debate' }),
        repo: await keys({ repoTag: 'repo:example/service' }),
        verified: await keys({ quarantineStatus: 'verified' }),
        quarantined: await keys({ quarantineStatus: 'quarantined' }),
        scanning: await keys({ quarantineStatus: 'scanning' }),
        text: await keys({ text: 'diff' }),
        literal: await keys({ text: '100%' }),
        wildcard: await keys({ text: '%' }),
      };
    });
    expect(outcome.category).toEqual(['core/other-package']);
    expect(outcome.feature).toEqual([KEY]);
    expect(outcome.repo).toEqual([KEY]);
    expect(outcome.verified).toEqual([KEY]);
    expect(outcome.quarantined).toEqual(['core/other-package']);
    expect(outcome.scanning).toEqual([]);
    expect(outcome.text).toEqual(['core/other-package']);
    expect(outcome.literal).toEqual(['core/other-package']);
    expect(outcome.wildcard).toEqual(['core/other-package']);
  });

  it('lets the read pool read a package but not write one', async () => {
    const outcome = await rolledBackAs('read', async (tx) => {
      const read = await packages.get(tx, KEY, '1.0.0');
      const write = await packages.upsert(tx, row(1, '1.0.0'));
      return { read, write };
    });
    expect(outcome.read).toEqual({ ok: true, value: null });
    expect(!outcome.write.ok && outcome.write.error.code).toBe('forbidden');
  });

  it('gives the app pool no access to packages', async () => {
    const result = await rolledBackAs('app', (tx) => packages.get(tx, KEY));
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});
