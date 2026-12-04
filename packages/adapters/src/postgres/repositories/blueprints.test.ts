// SPDX-License-Identifier: Apache-2.0
import type { StoredBlueprintRecord, StoredEvalRunRow } from '@ambrosio/app-blueprints';
import type { BlueprintManifest } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import {
  PgBlueprintRepository,
  PgEvalCaseRepository,
  PgEvalRunRepository,
  PgOverlayRepository,
} from './blueprints.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const KEY = 'repo-test-blueprint';

function manifestFor(key: string, version: string): BlueprintManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'Blueprint',
    metadata: { key, version, role: 'reviewer', description: `Blueprint ${key}` },
    spec: {
      lane: 'interactive',
      modelClass: 'reviewer',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: 'instructions.md',
      skills: [],
      rubrics: [],
      context: { knowledgeFlavours: ['business-rule'], scope: 'from-diff', maxTokens: 1000 },
      tools: { shell: { allow: [], deny: [] }, mcp: [], network: false },
      inputs: { schema: 'schemas/in.json' },
      outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
      budgets: { maxTurns: 10, timeoutSec: 60 },
      evals: 'evals/',
    },
  };
}

function record(
  version: string,
  status: StoredBlueprintRecord['status'],
  overrides: Partial<StoredBlueprintRecord> = {},
): StoredBlueprintRecord {
  return {
    key: KEY,
    version,
    pack: 'core',
    manifest: manifestFor(KEY, version),
    contentHash: HASH_A,
    status,
    files: [{ path: 'instructions.md', content: '# Review\n' }],
    ...overrides,
  };
}

function runRow(n: number, overrides: Partial<StoredEvalRunRow> = {}): StoredEvalRunRow {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    blueprintKey: KEY,
    blueprintVersion: '1.0.0',
    model: 'model-a',
    bagMode: 'empty',
    results: {
      summary: { score: 0.5, passedCases: 1, failedCases: 1, total: 2 },
      cases: [{ caseId: 'c1', passed: true, score: 1 }],
    },
    score: 0.5,
    aborted: false,
    createdAt: new Date(`2030-01-0${n}T00:00:00.000Z`),
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgBlueprintRepository', () => {
  const blueprints = new PgBlueprintRepository();

  it('stores a version with its manifest and files and reads it back', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await blueprints.insert(tx, record('1.0.0', 'draft'));
      return blueprints.get(tx, KEY, '1.0.0');
    });
    expect(read).toEqual({ ok: true, value: record('1.0.0', 'draft') });
  });

  it('accepts the same version with the same hash and refuses a different hash', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await blueprints.insert(tx, record('1.0.0', 'draft'));
      const same = await blueprints.insert(tx, record('1.0.0', 'draft'));
      const different = await blueprints.insert(
        tx,
        record('1.0.0', 'draft', { contentHash: HASH_B }),
      );
      return { same, different };
    });
    expect(outcome.same.ok).toBe(true);
    expect(!outcome.different.ok && outcome.different.error.code).toBe('conflict');
  });

  it('returns the highest version by semantic order when none is named', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      for (const version of ['1.2.0', '1.10.0', '1.9.3']) {
        await blueprints.insert(tx, record(version, 'published'));
      }
      await blueprints.insert(tx, record('2.0.0', 'draft'));
      return {
        newest: await blueprints.get(tx, KEY),
        latestPublished: await blueprints.findLatestPublished(tx, KEY),
        missing: await blueprints.get(tx, 'no-such-blueprint'),
        noPublished: await blueprints.findLatestPublished(tx, 'no-such-blueprint'),
      };
    });
    expect(outcome.newest.ok && outcome.newest.value?.version).toBe('2.0.0');
    expect(outcome.latestPublished.ok && outcome.latestPublished.value?.version).toBe('1.10.0');
    expect(outcome.missing).toEqual({ ok: true, value: null });
    expect(outcome.noPublished).toEqual({ ok: true, value: null });
  });

  it('moves a version from draft to published to retired and refuses anything else', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await blueprints.insert(tx, record('1.0.0', 'draft'));
      const skip = await blueprints.updateStatus(tx, KEY, '1.0.0', 'retired');
      const publish = await blueprints.updateStatus(tx, KEY, '1.0.0', 'published');
      const back = await blueprints.updateStatus(tx, KEY, '1.0.0', 'draft');
      const retire = await blueprints.updateStatus(tx, KEY, '1.0.0', 'retired');
      const revive = await blueprints.updateStatus(tx, KEY, '1.0.0', 'published');
      const missing = await blueprints.updateStatus(tx, KEY, '9.9.9', 'published');
      return {
        skip,
        publish,
        back,
        retire,
        revive,
        missing,
        final: await blueprints.get(tx, KEY, '1.0.0'),
      };
    });
    expect(!outcome.skip.ok && outcome.skip.error.code).toBe('precondition_failed');
    expect(outcome.publish.ok).toBe(true);
    expect(!outcome.back.ok && outcome.back.error.code).toBe('precondition_failed');
    expect(outcome.retire.ok).toBe(true);
    expect(!outcome.revive.ok && outcome.revive.error.code).toBe('precondition_failed');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.final.ok && outcome.final.value?.status).toBe('retired');
  });

  it('pages the list by key and version and rejects a malformed cursor', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await blueprints.insert(tx, record('1.0.0', 'draft'));
      await blueprints.insert(tx, record('1.1.0', 'published'));
      const first = await blueprints.list(tx, { limit: 1 });
      const all = await blueprints.list(tx, {});
      const bad = await blueprints.list(tx, { cursor: '!!' });
      return { first, all, bad };
    });
    expect(outcome.first.ok && outcome.first.value.items).toHaveLength(1);
    expect(outcome.first.ok && outcome.first.value.nextCursor).not.toBeNull();
    const mine = outcome.all.ok ? outcome.all.value.items.filter((i) => i.key === KEY) : [];
    expect(mine).toEqual([
      {
        key: KEY,
        version: '1.0.0',
        title: `Blueprint ${KEY}`,
        lane: 'interactive',
        status: 'draft',
      },
      {
        key: KEY,
        version: '1.1.0',
        title: `Blueprint ${KEY}`,
        lane: 'interactive',
        status: 'published',
      },
    ]);
    expect(!outcome.bad.ok && outcome.bad.error.code).toBe('validation_failed');
  });

  it('refuses an update to a released version identity at the database', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await blueprints.insert(tx, record('1.0.0', 'published'));
      return txOf(tx)
        .updateTable('public.blueprint')
        .set({ content_hash: HASH_B })
        .where('key', '=', KEY)
        .execute()
        .then(
          () => 'updated',
          () => 'refused',
        );
    });
    expect(outcome).toBe('refused');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgOverlayRepository', () => {
  const overlays = new PgOverlayRepository();

  it('returns org, team and personal overlays and a repo overlay only for its repository', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const rows = [
        { layer: 'personal', pack: 'me', patch: { skills: ['p'] } },
        { layer: 'repo', pack: 'acme/api', patch: { skills: ['r'] } },
        { layer: 'repo', pack: 'acme/web', patch: { skills: ['w'] } },
        { layer: 'team', pack: 'team-a', patch: { skills: ['t'] } },
        { layer: 'org', pack: 'acme', patch: { skills: ['o'] } },
      ] as const;
      for (const row of rows) {
        await overlays.upsert(tx, { blueprintKey: KEY, ...row });
      }
      return {
        forApi: await overlays.listForBlueprint(tx, KEY, 'acme/api'),
        noRepo: await overlays.listForBlueprint(tx, KEY, null),
        undefinedRepo: await overlays.listForBlueprint(tx, KEY),
        otherKey: await overlays.listForBlueprint(tx, 'other-blueprint', 'acme/api'),
      };
    });
    const layers = (r: typeof outcome.forApi) => (r.ok ? r.value.map((o) => o.layer) : []);
    expect(layers(outcome.forApi)).toEqual(['org', 'team', 'repo', 'personal']);
    expect(layers(outcome.noRepo)).toEqual(['org', 'team', 'personal']);
    expect(layers(outcome.undefinedRepo)).toEqual(['org', 'team', 'personal']);
    expect(outcome.otherKey).toEqual({ ok: true, value: [] });
    expect(outcome.forApi.ok && outcome.forApi.value[2]?.pack).toBe('acme/api');
  });

  it('replaces the patch of an existing overlay', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await overlays.upsert(tx, {
        blueprintKey: KEY,
        layer: 'org',
        pack: 'acme',
        patch: { skills: ['one'] },
      });
      await overlays.upsert(tx, {
        blueprintKey: KEY,
        layer: 'org',
        pack: 'acme',
        patch: { skills: ['two'] },
      });
      return overlays.listForBlueprint(tx, KEY);
    });
    expect(read.ok && read.value).toEqual([
      { blueprintKey: KEY, layer: 'org', pack: 'acme', patch: { skills: ['two'] } },
    ]);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgEvalCaseRepository', () => {
  const cases = new PgEvalCaseRepository();

  it('round-trips expected values, graders and verdict details', async () => {
    const seeded = {
      id: '00000000-0000-4000-8000-0000000e0001',
      blueprintKey: KEY,
      inputRef: 'inputs/one.json',
      expected: { findings: [] },
      graders: [{ kind: 'exact' }, { kind: 'contains', needle: 'x' }],
      origin: 'verdict',
      details: { kind: 'verdict', verdict: 'false_positive' },
    } as const;
    const read = await rolledBackAs('app', async (tx) => {
      await cases.insert(tx, seeded);
      return cases.listForBlueprint(tx, KEY);
    });
    expect(read).toEqual({ ok: true, value: [seeded] });
  });

  it('keeps a missing expected value absent and refuses a duplicate id', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = {
        id: '00000000-0000-4000-8000-0000000e0002',
        blueprintKey: KEY,
        inputRef: 'inputs/two.json',
        expected: undefined,
        graders: [],
        origin: 'seeded',
      } as const;
      await cases.insert(tx, row);
      const duplicate = await cases.insert(tx, row);
      return { duplicate, read: await cases.listForBlueprint(tx, KEY) };
    });
    expect(!outcome.duplicate.ok && outcome.duplicate.error.code).toBe('conflict');
    expect(outcome.read.ok && outcome.read.value[0]?.expected).toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgEvalRunRepository', () => {
  const runs = new PgEvalRunRepository();

  it('returns the newest scored run and skips aborted runs', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await runs.insert(tx, runRow(1, { score: 0.4 }));
      await runs.insert(tx, runRow(2, { score: 0.9, bagMode: 'starter' }));
      await runs.insert(
        tx,
        runRow(3, {
          score: null,
          aborted: true,
          abortError: { code: 'external_failed', message: 'down' },
        }),
      );
      return {
        latest: await runs.latestForVersion(tx, KEY, '1.0.0'),
        empty: await runs.latestForVersion(tx, KEY, '1.0.0', 'empty'),
        none: await runs.latestForVersion(tx, KEY, '2.0.0'),
        all: await runs.listForVersion(tx, KEY, '1.0.0'),
      };
    });
    expect(outcome.latest.ok && outcome.latest.value?.score).toBe(0.9);
    expect(outcome.empty.ok && outcome.empty.value?.score).toBe(0.4);
    expect(outcome.none).toEqual({ ok: true, value: null });
    expect(outcome.all.ok && outcome.all.value.map((r) => r.createdAt.toISOString())).toEqual([
      '2030-01-01T00:00:00.000Z',
      '2030-01-02T00:00:00.000Z',
      '2030-01-03T00:00:00.000Z',
    ]);
    const aborted = outcome.all.ok ? outcome.all.value[2] : undefined;
    expect(aborted?.aborted).toBe(true);
    expect(aborted?.abortError).toEqual({ code: 'external_failed', message: 'down' });
  });

  it('refuses a second insert of the same run id', async () => {
    const result = await rolledBackAs('app', async (tx) => {
      await runs.insert(tx, runRow(1));
      return runs.insert(tx, runRow(1));
    });
    expect(!result.ok && result.error.code).toBe('conflict');
  });
});
