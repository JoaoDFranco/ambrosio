// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { CachedHit, CachedRetrieval } from '@ambrosio/app-knowledge';
import { type Clock } from '@ambrosio/kernel';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import {
  seedChangeset,
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import {
  MAX_DEDUPE_NEIGHBOURS,
  MAX_SEARCH_FETCH,
  PgIngestDedupeLookup,
  PgRetrievalCache,
  TRIGRAM_MIN_SIMILARITY,
  matchUnitKeys,
  unitsInWorkspace,
  vectorLiteral,
  widenUntil,
} from './knowledge-search.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX: Tx = { __brain: 'unused' } as unknown as Tx;
const WORKSPACE_A = '00000000-0000-4000-8000-00000000c0a1';
const WORKSPACE_B = '00000000-0000-4000-8000-00000000c0b2';
const UNIT_ONE = '00000000-0000-4000-8000-0000000000e1';
const UNIT_TWO = '00000000-0000-4000-8000-0000000000e2';
const CLOCK: Clock = { now: () => new Date('2026-06-01T00:00:00.000Z') };

function hitOf(unitId: string, unitKey: string): CachedHit {
  return {
    unitId,
    unitKey,
    rev: 2,
    confidence: 'verified',
    machineOnly: false,
    disputed: false,
    stale: false,
    contradictsLabel: false,
    statement: `statement of ${unitKey}`,
    concepts: ['refunds'],
    successor: null,
    originBrain: null,
    anchors: [{ path: 'src/refunds.ts', blobSha: 'a'.repeat(40) }],
    scoreTrace: {
      ranks: { lexical: 1, structural: null, vector: 3 },
      fusedScore: 0.03,
      rerankScore: null,
      hopPath: [],
      filtersPassed: ['workspace', 'classification'],
      activityFactor: 1,
      anchoredCommitCount28d: 4,
      confidenceMethod: 'calibrated-band',
      calibrationVersion: 1,
      originBrain: 'personal',
    },
  };
}

function entryOf(overrides: Partial<CachedRetrieval> = {}): CachedRetrieval {
  return {
    keyHash: 'cache-key-1',
    workspaceId: WORKSPACE_A,
    scopes: [`${WORKSPACE_A}:*`],
    watermark: 7,
    epoch: 0,
    hits: [hitOf(UNIT_ONE, 'billing/refund-window')],
    cachedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

async function currentEpochOf(tx: Tx): Promise<number> {
  const result = await sql<{ epoch: string }>`SELECT brain.current_epoch()::text AS epoch`.execute(
    txOf(tx),
  );
  return Number(result.rows[0]?.epoch);
}

describe('search constants and helpers', () => {
  it('matches trigrams from a similarity of three tenths', () => {
    expect(TRIGRAM_MIN_SIMILARITY).toBe(0.3);
  });

  it('formats an embedding as a vector literal', () => {
    const literal = vectorLiteral(new Float32Array([0.5, -1, 2]));
    expect(literal.ok && literal.value).toBe('[0.5,-1,2]');
  });

  it('rejects an empty embedding and one with a non-finite component', () => {
    for (const vector of [[], [1, Number.NaN], [Number.POSITIVE_INFINITY]]) {
      const literal = vectorLiteral(vector);
      expect(literal.ok).toBe(false);
      if (!literal.ok) {
        expect(literal.error.code).toBe('validation_failed');
      }
    }
  });

  it('asks for a wider slice until enough rows survive filtering', async () => {
    const source = Array.from({ length: 40 }, (_, index) => index + 1);
    const asked: number[] = [];
    const kept = await widenUntil({
      limit: 3,
      fetch: (fetchLimit) => {
        asked.push(fetchLimit);
        return Promise.resolve(source.slice(0, fetchLimit));
      },
      keep: (rows) => Promise.resolve(rows.filter((row) => row % 10 === 0)),
    });
    expect(kept).toEqual([10, 20, 30]);
    expect(asked).toEqual([3, 12, 48]);
  });

  it('stops widening once the source has no more rows', async () => {
    const asked: number[] = [];
    const kept = await widenUntil({
      limit: 3,
      fetch: (fetchLimit) => {
        asked.push(fetchLimit);
        return Promise.resolve([1, 2, 3, 4, 5].slice(0, fetchLimit));
      },
      keep: () => Promise.resolve([]),
    });
    expect(kept).toEqual([]);
    expect(asked).toEqual([3, 12]);
  });

  it('never asks a search function for more than the fetch ceiling', async () => {
    const asked: number[] = [];
    await widenUntil({
      limit: 1000,
      fetch: (fetchLimit) => {
        asked.push(fetchLimit);
        return Promise.resolve(Array.from({ length: fetchLimit }, (_, index) => index));
      },
      keep: () => Promise.resolve([]),
    });
    expect(asked).toEqual([1000, MAX_SEARCH_FETCH]);
  });
});

describe('PgRetrievalCache argument checks', () => {
  const cache = new PgRetrievalCache();

  async function codeOf(
    outcome: Promise<{ readonly ok: boolean; readonly error?: { code: string } }>,
  ) {
    const settled = await outcome;
    expect(settled.ok).toBe(false);
    return settled.error?.code;
  }

  it('rejects a put without a workspace or a key', async () => {
    expect(await codeOf(cache.put(NO_TX, entryOf({ workspaceId: ' ' })))).toBe('validation_failed');
    expect(await codeOf(cache.put(NO_TX, entryOf({ keyHash: '' })))).toBe('validation_failed');
  });

  it('rejects a put whose scopes are not qualified by its own workspace', async () => {
    for (const scopes of [[], ['team-alpha'], [`${WORKSPACE_B}:*`], [`${WORKSPACE_A}:*`, '*']]) {
      expect(await codeOf(cache.put(NO_TX, entryOf({ scopes })))).toBe('validation_failed');
    }
  });

  it('rejects a put with a negative watermark, a fractional epoch or a hit without a unit id', async () => {
    expect(await codeOf(cache.put(NO_TX, entryOf({ watermark: -1 })))).toBe('validation_failed');
    expect(await codeOf(cache.put(NO_TX, entryOf({ epoch: 1.5 })))).toBe('validation_failed');
    expect(
      await codeOf(cache.put(NO_TX, entryOf({ hits: [hitOf('not-a-uuid', 'billing/refunds')] }))),
    ).toBe('validation_failed');
  });

  it('rejects a get without a key and an invalidation with a malformed scope', async () => {
    expect(await codeOf(cache.get(NO_TX, ''))).toBe('validation_failed');
    for (const scope of ['team-alpha', `${WORKSPACE_A}:`, 'workspace:team', ':x']) {
      expect(await codeOf(cache.invalidateScopes(NO_TX, [scope]))).toBe('validation_failed');
    }
  });

  it('invalidates nothing for an empty list of scopes', async () => {
    const outcome = await cache.invalidateScopes(NO_TX, []);
    expect(outcome.ok && outcome.value).toBe(0);
  });
});

describe('PgIngestDedupeLookup argument checks', () => {
  it('rejects an empty workspace id', async () => {
    const lookup = new PgIngestDedupeLookup({ workspaceId: '', clock: CLOCK });
    const outcome = await lookup.neighbours(NO_TX, { key: 'a/b', statement: 'text', anchors: [] });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('finds no neighbours for a candidate without a key or a statement', async () => {
    const lookup = new PgIngestDedupeLookup({ workspaceId: WORKSPACE_A, clock: CLOCK });
    const outcome = await lookup.neighbours(NO_TX, { key: ' ', statement: '', anchors: [] });
    expect(outcome.ok && outcome.value.length).toBe(0);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgRetrievalCache', () => {
  const cache = new PgRetrievalCache();

  it('returns what was stored on the application pool', async () => {
    await rolledBackAs('app', async (tx) => {
      const epoch = await currentEpochOf(tx);
      const stored = await cache.put(tx, entryOf({ epoch }));
      expect(stored.ok).toBe(true);
      const found = await cache.get(tx, 'cache-key-1');
      expect(found.ok && found.value).toEqual(entryOf({ epoch }));
    });
  });

  it('returns nothing for an unknown key', async () => {
    await rolledBackAs('app', async (tx) => {
      const found = await cache.get(tx, 'never-stored');
      expect(found.ok && found.value).toBeNull();
    });
  });

  it('replaces the entry stored under the same key', async () => {
    await rolledBackAs('app', async (tx) => {
      const epoch = await currentEpochOf(tx);
      await cache.put(tx, entryOf({ epoch, watermark: 7 }));
      await cache.put(
        tx,
        entryOf({
          epoch,
          watermark: 9,
          hits: [hitOf(UNIT_TWO, 'billing/dispute-window')],
        }),
      );
      const found = await cache.get(tx, 'cache-key-1');
      expect(found.ok && found.value?.watermark).toBe(9);
      expect(found.ok && found.value?.hits.map((hit) => hit.unitKey)).toEqual([
        'billing/dispute-window',
      ]);
    });
  });

  it('serves nothing once the visibility epoch has moved on', async () => {
    await rolledBackAs('owner', async (tx) => {
      const epoch = await currentEpochOf(tx);
      await cache.put(tx, entryOf({ epoch }));
      const before = await cache.get(tx, 'cache-key-1');
      expect(before.ok && before.value).not.toBeNull();
      await sql`UPDATE brain.visibility_epoch SET epoch = epoch + 1 WHERE singleton`.execute(
        txOf(tx),
      );
      const after = await cache.get(tx, 'cache-key-1');
      expect(after.ok && after.value).toBeNull();
    });
  });

  it('drops an entry cached at a watermark once a newer watermark invalidates the epoch', async () => {
    await rolledBackAs('owner', async (tx) => {
      const epoch = await currentEpochOf(tx);
      await cache.put(tx, entryOf({ epoch, watermark: 7 }));
      const cached = await cache.get(tx, 'cache-key-1');
      expect(cached.ok && cached.value?.watermark).toBe(7);
      await sql`UPDATE brain.visibility_epoch SET epoch = epoch + 1 WHERE singleton`.execute(
        txOf(tx),
      );
      const stale = await cache.get(tx, 'cache-key-1');
      expect(stale.ok && stale.value).toBeNull();
      const renewed = await currentEpochOf(tx);
      await cache.put(tx, entryOf({ epoch: renewed, watermark: 8 }));
      const fresh = await cache.get(tx, 'cache-key-1');
      expect(fresh.ok && fresh.value?.watermark).toBe(8);
    });
  });

  it('removes only the entries of the named scopes and of the whole workspace', async () => {
    await rolledBackAs('app', async (tx) => {
      const epoch = await currentEpochOf(tx);
      const whole = `${WORKSPACE_A}:*`;
      await cache.put(tx, entryOf({ epoch, keyHash: 'whole', scopes: [whole] }));
      await cache.put(
        tx,
        entryOf({ epoch, keyHash: 'alpha', scopes: [`${WORKSPACE_A}:team:alpha`] }),
      );
      await cache.put(
        tx,
        entryOf({ epoch, keyHash: 'beta', scopes: [`${WORKSPACE_A}:team:beta`] }),
      );
      await cache.put(
        tx,
        entryOf({
          epoch,
          keyHash: 'other-workspace',
          workspaceId: WORKSPACE_B,
          scopes: [`${WORKSPACE_B}:team:alpha`],
        }),
      );
      const removed = await cache.invalidateScopes(tx, [`${WORKSPACE_A}:team:alpha`]);
      expect(removed.ok && removed.value).toBe(2);
      const survivors: string[] = [];
      for (const key of ['whole', 'alpha', 'beta', 'other-workspace']) {
        const found = await cache.get(tx, key);
        if (found.ok && found.value !== null) {
          survivors.push(key);
        }
      }
      expect(survivors).toEqual(['beta', 'other-workspace']);
    });
  });

  it('removes every entry of a workspace and leaves the others', async () => {
    await rolledBackAs('app', async (tx) => {
      const epoch = await currentEpochOf(tx);
      await cache.put(
        tx,
        entryOf({ epoch, keyHash: 'alpha', scopes: [`${WORKSPACE_A}:team:alpha`] }),
      );
      await cache.put(tx, entryOf({ epoch, keyHash: 'whole' }));
      await cache.put(
        tx,
        entryOf({
          epoch,
          keyHash: 'other-workspace',
          workspaceId: WORKSPACE_B,
          scopes: [`${WORKSPACE_B}:*`],
        }),
      );
      const removed = await cache.invalidateScopes(tx, [`${WORKSPACE_A}:*`]);
      expect(removed.ok && removed.value).toBe(2);
      const kept = await cache.get(tx, 'other-workspace');
      expect(kept.ok && kept.value).not.toBeNull();
    });
  });

  it('removes every entry for the wildcard scope', async () => {
    await rolledBackAs('app', async (tx) => {
      const epoch = await currentEpochOf(tx);
      await cache.put(tx, entryOf({ epoch, keyHash: 'first' }));
      await cache.put(
        tx,
        entryOf({
          epoch,
          keyHash: 'second',
          workspaceId: WORKSPACE_B,
          scopes: [`${WORKSPACE_B}:*`],
        }),
      );
      const removed = await cache.invalidateScopes(tx, ['*']);
      expect(removed.ok && removed.value).toBeGreaterThanOrEqual(2);
      for (const key of ['first', 'second']) {
        const found = await cache.get(tx, key);
        expect(found.ok && found.value).toBeNull();
      }
    });
  });

  it('refuses to read, store or remove entries through the read pool', async () => {
    const read = await rolledBackAs('read', async (tx) => cache.get(tx, 'cache-key-1'));
    expect(!read.ok && read.error.code).toBe('forbidden');
    const stored = await rolledBackAs('read', async (tx) => cache.put(tx, entryOf()));
    expect(stored.ok).toBe(false);
    if (!stored.ok) {
      expect(stored.error.code).toBe('forbidden');
    }
    const removed = await rolledBackAs('read', async (tx) => cache.invalidateScopes(tx, ['*']));
    expect(removed.ok).toBe(false);
    if (!removed.ok) {
      expect(removed.error.code).toBe('forbidden');
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('key and workspace lookups', () => {
  it('matches the units of one workspace whose key resembles the query', async () => {
    const found = await rolledBackAs('owner', async (tx) => {
      const mine = await seedWorkspace(tx, 'search');
      const other = await seedWorkspace(tx, 'search');
      await seedUnit(tx, mine, { key: 'billing/refund-window' });
      await seedUnit(tx, mine, { key: 'onboarding/laptop-setup' });
      await seedUnit(tx, other, { key: 'billing/refund-window' });
      await setLocalRole(tx, 'read');
      return matchUnitKeys(txOf(tx), {
        workspaceId: mine,
        query: 'billing/refund-windows',
        ceiling: 'internal',
        limit: 5,
      });
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.score).toBeGreaterThanOrEqual(TRIGRAM_MIN_SIMILARITY);
  });

  it('keeps the units that belong to the workspace in the order given', async () => {
    const owned = await rolledBackAs('owner', async (tx) => {
      const mine = await seedWorkspace(tx, 'search');
      const other = await seedWorkspace(tx, 'search');
      const first = await seedUnit(tx, mine);
      const foreign = await seedUnit(tx, other);
      const second = await seedUnit(tx, mine);
      await setLocalRole(tx, 'read');
      const kept = await unitsInWorkspace(txOf(tx), mine, [second.id, foreign.id, first.id]);
      return { kept, expected: [second.id, first.id] };
    });
    expect(owned.kept).toEqual(owned.expected);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgIngestDedupeLookup', () => {
  async function neighboursAs<Seeded extends { readonly workspaceId: string }>(
    seed: (tx: Tx) => Promise<Seeded>,
    candidate: (seeded: Seeded) => { key: string; statement: string },
  ): Promise<{
    seeded: Seeded;
    neighbours: readonly {
      unitKey: string;
      statement: string;
      rev: number;
      originKeys: readonly string[];
    }[];
  }> {
    return rolledBackAs('owner', async (tx) => {
      const seeded = await seed(tx);
      await setLocalRole(tx, 'ingest');
      const lookup = new PgIngestDedupeLookup({ workspaceId: seeded.workspaceId, clock: CLOCK });
      const outcome = await lookup.neighbours(tx, { ...candidate(seeded), anchors: [] });
      if (!outcome.ok) {
        throw new Error(outcome.error.message);
      }
      return { seeded, neighbours: outcome.value };
    });
  }

  it('lists the unit with the same key first, then statement matches with their origin keys', async () => {
    const { seeded, neighbours } = await neighboursAs(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'dedupe');
        const sameKey = await seedUnit(tx, workspaceId, { key: 'billing/refund-window' });
        await seedRevision(tx, sameKey.id, 1, { statement: 'completely unrelated wording here' });
        const similar = await seedUnit(tx, workspaceId, { key: 'billing/refund-days' });
        const revision = await seedRevision(tx, similar.id, 1, {
          statement: 'refunds are issued within fourteen days of purchase',
        });
        const alpha = await seedSource(tx, workspaceId);
        const beta = await seedSource(tx, workspaceId);
        await seedEvidence(tx, revision, beta.id);
        await seedEvidence(tx, revision, alpha.id);
        return { workspaceId, expectedOrigins: [alpha.originKey, beta.originKey].sort() };
      },
      () => ({
        key: 'billing/refund-window',
        statement: 'refunds are issued within fourteen days of purchase',
      }),
    );
    expect(neighbours.map((neighbour) => neighbour.unitKey)).toEqual([
      'billing/refund-window',
      'billing/refund-days',
    ]);
    const similar = neighbours[1];
    expect(similar?.rev).toBe(1);
    expect(similar?.statement).toBe('refunds are issued within fourteen days of purchase');
    expect([...(similar?.originKeys ?? [])].sort()).toEqual(seeded.expectedOrigins);
    expect(neighbours[0]?.originKeys).toEqual([]);
  });

  it('never lists a unit of another workspace', async () => {
    const { neighbours } = await neighboursAs(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'dedupe');
        const other = await seedWorkspace(tx, 'dedupe');
        const foreign = await seedUnit(tx, other, { key: 'billing/refund-window' });
        await seedRevision(tx, foreign.id, 1, {
          statement: 'refunds are issued within fourteen days of purchase',
        });
        return { workspaceId };
      },
      () => ({
        key: 'billing/refund-window',
        statement: 'refunds are issued within fourteen days of purchase',
      }),
    );
    expect(neighbours).toEqual([]);
  });

  it('leaves out units that are staged, deprecated or restricted', async () => {
    const { neighbours } = await neighboursAs(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'dedupe');
        const staged = await seedChangeset(tx, { status: 'staged' });
        const stagedUnit = await seedUnit(tx, workspaceId, { key: 'ops/staged-rule' });
        await seedRevision(tx, stagedUnit.id, 1, {
          statement: 'pagers rotate every monday morning',
          changesetId: staged.id,
        });
        const deprecated = await seedUnit(tx, workspaceId, { key: 'ops/deprecated-rule' });
        await seedRevision(tx, deprecated.id, 1, {
          statement: 'pagers rotate every monday morning',
          unitStatus: 'deprecated',
        });
        const restricted = await seedUnit(tx, workspaceId, {
          key: 'ops/restricted-rule',
          classification: 'restricted',
        });
        await seedRevision(tx, restricted.id, 1, {
          statement: 'pagers rotate every monday morning',
        });
        const visible = await seedUnit(tx, workspaceId, { key: 'ops/visible-rule' });
        await seedRevision(tx, visible.id, 1, { statement: 'pagers rotate every monday morning' });
        return { workspaceId };
      },
      () => ({ key: 'ops/deprecated-rule', statement: 'pagers rotate every monday morning' }),
    );
    expect(neighbours.map((neighbour) => neighbour.unitKey)).toEqual(['ops/visible-rule']);
  });

  it('returns at most ten neighbours', async () => {
    const { neighbours } = await neighboursAs(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'dedupe');
        for (let index = 1; index <= MAX_DEDUPE_NEIGHBOURS + 3; index += 1) {
          const unit = await seedUnit(tx, workspaceId, { key: `ops/rule-${String(index)}` });
          await seedRevision(tx, unit.id, 1, {
            statement: `canary rollouts pause at five percent variant ${String(index)}`,
          });
        }
        return { workspaceId };
      },
      () => ({ key: 'ops/new-rule', statement: 'canary rollouts pause at five percent' }),
    );
    expect(neighbours).toHaveLength(MAX_DEDUPE_NEIGHBOURS);
  });

  it('serves the newest visible revision of a unit', async () => {
    const { neighbours } = await neighboursAs(
      async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'dedupe');
        const unit = await seedUnit(tx, workspaceId, { key: 'ops/rotation' });
        const published = await seedChangeset(tx);
        const staged = await seedChangeset(tx, { status: 'staged' });
        await seedRevision(tx, unit.id, 1, {
          statement: 'pagers rotate every monday',
          changesetId: published.id,
        });
        await seedRevision(tx, unit.id, 2, {
          statement: 'pagers rotate every friday',
          changesetId: staged.id,
        });
        return { workspaceId };
      },
      () => ({ key: 'ops/rotation', statement: '' }),
    );
    expect(neighbours.map((neighbour) => [neighbour.rev, neighbour.statement])).toEqual([
      [1, 'pagers rotate every monday'],
    ]);
  });
});
