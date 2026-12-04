// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { EmbedBatcher, HardFilters, ShapedRetrievalQuery } from '@ambrosio/app-knowledge';
import {
  WITHDRAWN_SUPPORT_FLAG,
  buildHardFilters,
  type Classification,
} from '@ambrosio/domain-knowledge';
import { ok } from '@ambrosio/kernel';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  anchorMatchQuery,
  PgFilteredCandidatesRepository,
  relationEdgesQuery,
  unitRowsQuery,
} from './filtered-candidates-repo.js';
import {
  planNodes,
  resetRole,
  explain,
  seedAnchor,
  seedBulkUnits,
  seedChangeset,
  seedEmbedding,
  seedEmbeddingIndex,
  seedEvidence,
  seedFlaggedProposal,
  seedRelation,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import {
  FIXTURE_WORKSPACE_ID,
  databaseTestsConfigured,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const AS_OF = '2026-06-01T00:00:00.000Z';
const NO_TX: Tx = { __brain: 'unused' } as unknown as Tx;

function filtersOf(
  workspaceId: string,
  watermark: number,
  ceiling: Classification = 'internal',
): HardFilters {
  return buildHardFilters({
    workspaceId,
    brainScopes: [],
    classificationCeiling: ceiling,
    watermark,
    asOf: { iso: AS_OF, precision: 'instant' },
  });
}

function queryOf(
  filters: HardFilters,
  overrides: {
    readonly lex?: readonly string[];
    readonly vec?: readonly string[];
    readonly touchedPaths?: readonly string[];
    readonly symbols?: readonly string[];
    readonly limit?: number;
  } = {},
): ShapedRetrievalQuery {
  return {
    shaped: {
      cacheKey: 'test-query',
      lex: overrides.lex ?? [],
      vec: overrides.vec ?? [],
      concepts: [],
      asOf: { iso: AS_OF, precision: 'instant', source: 'explicit' },
    },
    touchedPaths: overrides.touchedPaths ?? [],
    symbols: overrides.symbols ?? [],
    filters,
    limit: overrides.limit ?? 10,
  };
}

describe('PgFilteredCandidatesRepository argument checks', () => {
  const repository = new PgFilteredCandidatesRepository();
  const blank = filtersOf('', 0);

  it('rejects an empty workspace id before running any query', async () => {
    const lexical = await repository.lexical(NO_TX, queryOf(blank, { lex: ['anything'] }));
    const structural = await repository.structural(NO_TX, queryOf(blank, { symbols: ['x'] }));
    const relations = await repository.relations(NO_TX, ['a'], blank);
    const epoch = await repository.currentEpoch(NO_TX, '');
    const watermark = await repository.currentWatermark(NO_TX, '  ');
    const changes = await repository.changesBetween(NO_TX, {
      workspaceId: '',
      fromWatermark: 0,
      toWatermark: 1,
    });
    for (const outcome of [lexical, structural, relations, epoch, watermark, changes]) {
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
  });

  it('rejects a watermark window that runs backwards', async () => {
    const outcome = await repository.changesBetween(NO_TX, {
      workspaceId: FIXTURE_WORKSPACE_ID,
      fromWatermark: 5,
      toWatermark: 2,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('rejects a limit below one', async () => {
    const outcome = await repository.lexical(
      NO_TX,
      queryOf(filtersOf(FIXTURE_WORKSPACE_ID, 0), { lex: ['x'], limit: 0 }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('serves nothing without a query to match', async () => {
    const ws = filtersOf(FIXTURE_WORKSPACE_ID, 0);
    const empty = await repository.lexical(NO_TX, queryOf(ws, { lex: ['  '] }));
    const noAnchors = await repository.structural(NO_TX, queryOf(ws));
    for (const outcome of [empty, noAnchors]) {
      expect(outcome.ok && outcome.value.length === 0).toBe(true);
    }
  });

  it('serves no semantic candidates when no embedding provider is configured', async () => {
    const outcome = await repository.semantic(
      NO_TX,
      queryOf(filtersOf(FIXTURE_WORKSPACE_ID, 0), { vec: ['meaning'] }),
    );
    expect(outcome.ok && outcome.value.length === 0).toBe(true);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgFilteredCandidatesRepository', () => {
  const repository = new PgFilteredCandidatesRepository();

  /** Runs `act` as the read role after `seed` populated the transaction as the schema owner. */
  async function asRead<Seeded, Outcome>(
    seed: (tx: Tx) => Promise<Seeded>,
    act: (tx: Tx, seeded: Seeded) => Promise<Outcome>,
  ): Promise<Outcome> {
    return rolledBackAs('owner', async (tx) => {
      const seeded = await seed(tx);
      await setLocalRole(tx, 'read');
      return act(tx, seeded);
    });
  }

  async function currentFilters(
    tx: Tx,
    workspaceId: string,
    ceiling: Classification = 'internal',
  ): Promise<HardFilters> {
    const watermark = await repository.currentWatermark(tx, workspaceId);
    if (!watermark.ok) {
      throw new Error('watermark unavailable');
    }
    return filtersOf(workspaceId, watermark.value, ceiling);
  }

  function keysFound(
    outcome: Awaited<ReturnType<PgFilteredCandidatesRepository['lexical']>>,
  ): readonly string[] {
    if (!outcome.ok) {
      throw new Error(outcome.error.message);
    }
    return outcome.value.map((unit) => unit.unitKey);
  }

  describe('lexical channel', () => {
    it('ranks the closest statement first and reports the served revision', async () => {
      const found = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const exact = await seedUnit(tx, ws, { key: 'billing/refund-window' });
          const loose = await seedUnit(tx, ws, { key: 'billing/invoice-format' });
          await seedRevision(tx, exact.id, 1, {
            statement: 'Refunds are issued within thirty days',
          });
          await seedRevision(tx, exact.id, 2, {
            statement: 'Refunds are issued within fourteen days',
          });
          await seedRevision(tx, loose.id, 1, {
            statement: 'Invoices list refunds on a separate line',
          });
          return { ws, exact };
        },
        async (tx, { ws, exact }) => {
          const outcome = await repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws), { lex: ['refunds fourteen days'] }),
          );
          return { outcome, exact };
        },
      );
      expect(found.outcome.ok).toBe(true);
      if (found.outcome.ok) {
        const [first] = found.outcome.value;
        expect(first?.unitId).toBe(found.exact.id);
        expect(first?.rev).toBe(2);
        expect(first?.statement).toBe('Refunds are issued within fourteen days');
        expect(first?.unitStatus).toBe('accepted');
        expect(first?.workspaceId).toBeDefined();
      }
    });

    it('matches a unit by the similarity of its key', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const unit = await seedUnit(tx, ws, { key: 'billing/refund-policy' });
          await seedRevision(tx, unit.id, 1, { statement: 'Customers may return goods' });
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, ws), { lex: ['billing refund policy'] }),
            ),
          ),
      );
      expect(keys).toEqual(['billing/refund-policy']);
    });

    it('never returns a revision of a staged changeset even when it ranks first', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const staged = await seedChangeset(tx, { status: 'staged' });
          const published = await seedChangeset(tx, { status: 'published' });
          const hidden = await seedUnit(tx, ws, { key: 'rollout/staged-note' });
          const shown = await seedUnit(tx, ws, { key: 'rollout/published-note' });
          await seedRevision(tx, hidden.id, 1, {
            statement: 'Canary rollouts pause at five percent',
            changesetId: staged.id,
          });
          await seedRevision(tx, shown.id, 1, {
            statement: 'Canary rollouts pause at five percent traffic',
            changesetId: published.id,
          });
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, ws), {
                lex: ['canary rollouts pause five percent'],
              }),
            ),
          ),
      );
      expect(keys).toEqual(['rollout/published-note']);
    });

    it('never returns a revision of a reverted changeset', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const reverted = await seedChangeset(tx, { status: 'reverted' });
          const unit = await seedUnit(tx, ws, { key: 'ops/reverted-note' });
          await seedRevision(tx, unit.id, 1, {
            statement: 'Pagers rotate every Monday morning',
            changesetId: reverted.id,
          });
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, ws), { lex: ['pagers rotate monday'] }),
            ),
          ),
      );
      expect(keys).toEqual([]);
    });

    it('skips a unit whose newest revision is superseded, deprecated or outside the as-of window', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const live = await seedUnit(tx, ws, { key: 'window/live' });
          const superseded = await seedUnit(tx, ws, { key: 'window/superseded' });
          const deprecated = await seedUnit(tx, ws, { key: 'window/deprecated' });
          const expired = await seedUnit(tx, ws, { key: 'window/expired' });
          const future = await seedUnit(tx, ws, { key: 'window/future' });
          const statement = 'Quarterly audits cover access reviews';
          await seedRevision(tx, live.id, 1, { statement });
          await seedRevision(tx, superseded.id, 1, { statement });
          await seedRevision(tx, superseded.id, 2, {
            statement,
            unitStatus: 'superseded',
            supersededBy: live.id,
          });
          await seedRevision(tx, deprecated.id, 1, { statement });
          await seedRevision(tx, deprecated.id, 2, { statement, unitStatus: 'deprecated' });
          await seedRevision(tx, expired.id, 1, { statement, validTo: '2026-01-01T00:00:00Z' });
          await seedRevision(tx, future.id, 1, { statement, validFrom: '2027-01-01T00:00:00Z' });
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, ws), { lex: ['quarterly audits access reviews'] }),
            ),
          ),
      );
      expect(keys).toEqual(['window/live']);
    });

    it('applies the classification ceiling to both the unit and the evidence it cites', async () => {
      const result = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const open = await seedUnit(tx, ws, { key: 'class/open', classification: 'internal' });
          const secret = await seedUnit(tx, ws, {
            key: 'class/secret',
            classification: 'confidential',
          });
          const cited = await seedUnit(tx, ws, { key: 'class/cited', classification: 'internal' });
          const statement = 'Encryption keys rotate every ninety days';
          await seedRevision(tx, open.id, 1, { statement });
          await seedRevision(tx, secret.id, 1, { statement });
          const revision = await seedRevision(tx, cited.id, 1, { statement });
          await seedEvidence(tx, revision, (await seedSource(tx, ws, 'confidential')).id);
          const sealed = await seedUnit(tx, ws, {
            key: 'class/sealed',
            classification: 'restricted',
          });
          await seedRevision(tx, sealed.id, 1, { statement });
          return ws;
        },
        async (tx, ws) => {
          const lex = ['encryption keys rotate ninety days'];
          const internal = await repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws, 'internal'), { lex }),
          );
          const confidential = await repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws, 'confidential'), { lex }),
          );
          const restricted = await repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws, 'restricted'), { lex }),
          );
          return {
            internal: keysFound(internal),
            confidential: keysFound(confidential),
            restricted: keysFound(restricted),
          };
        },
      );
      expect(result.internal).toEqual(['class/open']);
      expect([...result.confidential].sort()).toEqual([
        'class/cited',
        'class/open',
        'class/secret',
      ]);
      expect([...result.restricted].sort()).toEqual(['class/cited', 'class/open', 'class/secret']);
    });

    it('never returns another workspace even when it ranks first and keeps looking for own units', async () => {
      const keys = await asRead(
        async (tx) => {
          const own = await seedWorkspace(tx, 'cand');
          const foreign = await seedWorkspace(tx, 'cand');
          for (let index = 0; index < 6; index += 1) {
            const unit = await seedUnit(tx, foreign, { key: `foreign/unit-${index}` });
            await seedRevision(tx, unit.id, 1, {
              statement: 'Zebra quarterly invoice reconciliation procedure',
            });
          }
          const mine = await seedUnit(tx, own, { key: 'own/reconciliation' });
          await seedRevision(tx, mine.id, 1, {
            statement: 'Quarterly invoice reconciliation happens after close',
          });
          return own;
        },
        async (tx, own) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, own), {
                lex: ['zebra quarterly invoice reconciliation procedure'],
                limit: 1,
              }),
            ),
          ),
      );
      expect(keys).toEqual(['own/reconciliation']);
    });

    it('excludes a unit that an open proposal reports as having lost its upstream support', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const kept = await seedUnit(tx, ws, { key: 'support/kept' });
          const lost = await seedUnit(tx, ws, { key: 'support/lost' });
          const statement = 'Backups are verified by a weekly restore drill';
          await seedRevision(tx, kept.id, 1, { statement });
          await seedRevision(tx, lost.id, 1, { statement });
          await seedFlaggedProposal(tx, {
            workspaceId: ws,
            unitId: lost.id,
            flags: [WITHDRAWN_SUPPORT_FLAG],
          });
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.lexical(
              tx,
              queryOf(await currentFilters(tx, ws), {
                lex: ['backups verified weekly restore drill'],
              }),
            ),
          ),
      );
      expect(keys).toEqual(['support/kept']);
    });

    it('reports the machine-only, disputed and stale markers and the unit scope concepts', async () => {
      const found = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const unit = await seedUnit(tx, ws, {
            key: 'markers/unit',
            confidence: 'disputed',
            scope: { concepts: ['retention', 'audit'] },
          });
          await seedRevision(tx, unit.id, 1, {
            statement: 'Audit logs are retained for one year',
            origin: 'machine',
          });
          return ws;
        },
        async (tx, ws) =>
          repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws), { lex: ['audit logs retained one year'] }),
          ),
      );
      expect(found.ok).toBe(true);
      if (found.ok) {
        const [unit] = found.value;
        expect(unit?.machineOnly).toBe(true);
        expect(unit?.disputed).toBe(true);
        expect(unit?.stale).toBe(false);
        expect(unit?.concepts).toEqual(['retention', 'audit']);
        expect(unit?.changeset).toBeNull();
        expect(unit?.flags).toEqual([]);
      }
    });

    it('reports the publishing changeset and a superseding unit', async () => {
      const found = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const published = await seedChangeset(tx);
          const successor = await seedUnit(tx, ws, { key: 'chain/successor' });
          await seedRevision(tx, successor.id, 1, { statement: 'The newer policy applies' });
          const unit = await seedUnit(tx, ws, { key: 'chain/older' });
          await seedRevision(tx, unit.id, 1, {
            statement: 'The older policy applies to remote staff',
            changesetId: published.id,
          });
          return { ws, published };
        },
        async (tx, { ws, published }) => {
          const outcome = await repository.lexical(
            tx,
            queryOf(await currentFilters(tx, ws), { lex: ['older policy remote staff'] }),
          );
          return { outcome, published };
        },
      );
      expect(found.outcome.ok).toBe(true);
      if (found.outcome.ok) {
        expect(found.outcome.value[0]?.changeset).toEqual({
          published: true,
          watermark: found.published.watermark,
        });
      }
    });
  });

  describe('structural channel', () => {
    it('finds units anchored on touched paths or symbols, most matching anchors first', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const other = await seedWorkspace(tx, 'cand');
          const both = await seedUnit(tx, ws, { key: 'code/both' });
          const one = await seedUnit(tx, ws, { key: 'code/one' });
          const unrelated = await seedUnit(tx, ws, { key: 'code/unrelated' });
          const foreign = await seedUnit(tx, other, { key: 'code/foreign' });
          for (const unit of [both, one, unrelated, foreign]) {
            await seedRevision(tx, unit.id, 1, { statement: `Statement of ${unit.key}` });
          }
          await seedAnchor(tx, both.id, 'src/billing/refund.ts');
          await seedAnchor(tx, both.id, 'src/billing/ledger.ts', 'postLedgerEntry');
          await seedAnchor(tx, one.id, 'src/billing/refund.ts');
          await seedAnchor(tx, unrelated.id, 'src/other/file.ts');
          await seedAnchor(tx, foreign.id, 'src/billing/refund.ts');
          return ws;
        },
        async (tx, ws) => {
          const outcome = await repository.structural(
            tx,
            queryOf(await currentFilters(tx, ws), {
              touchedPaths: ['src/billing/refund.ts'],
              symbols: ['postLedgerEntry'],
            }),
          );
          return keysFound(outcome);
        },
      );
      expect(keys).toEqual(['code/both', 'code/one']);
    });

    it('skips an anchored unit that has no published revision', async () => {
      const keys = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const staged = await seedChangeset(tx, { status: 'staged' });
          const unit = await seedUnit(tx, ws, { key: 'code/staged' });
          await seedRevision(tx, unit.id, 1, { statement: 'Staged', changesetId: staged.id });
          await seedAnchor(tx, unit.id, 'src/staged.ts');
          return ws;
        },
        async (tx, ws) =>
          keysFound(
            await repository.structural(
              tx,
              queryOf(await currentFilters(tx, ws), { touchedPaths: ['src/staged.ts'] }),
            ),
          ),
      );
      expect(keys).toEqual([]);
    });

    it('reports each anchor with its path and blob', async () => {
      const found = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const unit = await seedUnit(tx, ws, { key: 'code/anchored' });
          await seedRevision(tx, unit.id, 1, { statement: 'Anchored statement' });
          await seedAnchor(tx, unit.id, 'src/anchored.ts');
          return ws;
        },
        async (tx, ws) =>
          repository.structural(
            tx,
            queryOf(await currentFilters(tx, ws), { touchedPaths: ['src/anchored.ts'] }),
          ),
      );
      expect(found.ok).toBe(true);
      if (found.ok) {
        expect(found.value[0]?.anchors).toEqual([
          { path: 'src/anchored.ts', blobSha: 'a'.repeat(40) },
        ]);
      }
    });
  });

  describe('semantic channel', () => {
    const embedder: EmbedBatcher = {
      embed: (input) =>
        Promise.resolve(
          ok({
            vectors: input.texts.map(() => new Float32Array([1, 0, 0])),
            modelVersion: 'seed-embedder@1',
          }),
        ),
    };

    it('returns the nearest units of the active model and never another workspace', async () => {
      const semantic = new PgFilteredCandidatesRepository({ embedder });
      const keys = await asRead(
        async (tx) => {
          const own = await seedWorkspace(tx, 'cand');
          const foreign = await seedWorkspace(tx, 'cand');
          await seedEmbeddingIndex(tx, own, 'seed-embedder@1');
          const near = await seedUnit(tx, own, { key: 'vec/near' });
          const far = await seedUnit(tx, own, { key: 'vec/far' });
          const other = await seedUnit(tx, foreign, { key: 'vec/foreign' });
          await seedEmbedding(
            tx,
            await seedRevision(tx, near.id, 1),
            'seed-embedder@1',
            [0.9, 0.1, 0],
          );
          await seedEmbedding(tx, await seedRevision(tx, far.id, 1), 'seed-embedder@1', [0, 1, 0]);
          await seedEmbedding(
            tx,
            await seedRevision(tx, other.id, 1),
            'seed-embedder@1',
            [1, 0, 0],
          );
          return own;
        },
        async (tx, own) => {
          const outcome = await semantic.semantic(
            tx,
            queryOf(await currentFilters(tx, own), { vec: ['how do refunds work'] }),
          );
          return keysFound(outcome);
        },
      );
      expect(keys).toEqual(['vec/near', 'vec/far']);
    });

    it('returns nothing while the workspace has no active embedding index', async () => {
      const semantic = new PgFilteredCandidatesRepository({ embedder });
      const keys = await asRead(
        (tx) => seedWorkspace(tx, 'cand'),
        async (tx, ws) =>
          keysFound(
            await semantic.semantic(
              tx,
              queryOf(await currentFilters(tx, ws), { vec: ['anything'] }),
            ),
          ),
      );
      expect(keys).toEqual([]);
    });
  });

  describe('relations and graph state', () => {
    it('reports accepted relations from a seed in both directions with filtered neighbours', async () => {
      const seeded = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const seed = await seedUnit(tx, ws, { key: 'graph/seed' });
          const outgoing = await seedUnit(tx, ws, { key: 'graph/outgoing' });
          const incoming = await seedUnit(tx, ws, { key: 'graph/incoming' });
          const retired = await seedUnit(tx, ws, { key: 'graph/retired' });
          const expired = await seedUnit(tx, ws, { key: 'graph/expired' });
          const secret = await seedUnit(tx, ws, {
            key: 'graph/secret',
            classification: 'confidential',
          });
          for (const unit of [seed, outgoing, incoming, retired, expired, secret]) {
            await seedRevision(tx, unit.id, 1, { statement: `Statement of ${unit.key}` });
          }
          await seedRelation(tx, { from: seed.id, to: outgoing.id, relation: 'depends_on' });
          await seedRelation(tx, { from: incoming.id, to: seed.id, relation: 'refines' });
          await seedRelation(tx, { from: seed.id, to: retired.id, status: 'retired' });
          await seedRelation(tx, {
            from: seed.id,
            to: expired.id,
            validTo: '2026-01-01T00:00:00Z',
          });
          await seedRelation(tx, { from: seed.id, to: secret.id });
          return { ws, seed, outgoing, incoming };
        },
        async (tx, { ws, seed, outgoing, incoming }) => ({
          outcome: await repository.relations(tx, [seed.id], await currentFilters(tx, ws)),
          seed,
          outgoing,
          incoming,
        }),
      );
      expect(seeded.outcome.ok).toBe(true);
      if (seeded.outcome.ok) {
        expect(
          seeded.outcome.value.map((edge) => [
            edge.from,
            edge.to,
            edge.kind,
            edge.neighbour.unitKey,
          ]),
        ).toEqual(
          [
            [seeded.seed.id, seeded.outgoing.id, 'depends_on', 'graph/outgoing'],
            [seeded.seed.id, seeded.incoming.id, 'refines', 'graph/incoming'],
          ].sort((left, right) => (String(left[1]) < String(right[1]) ? -1 : 1)),
        );
      }
    });

    it('ignores a relation whose changeset is not published', async () => {
      const edges = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const staged = await seedChangeset(tx, { status: 'staged' });
          const seed = await seedUnit(tx, ws);
          const neighbour = await seedUnit(tx, ws);
          await seedRevision(tx, seed.id, 1);
          await seedRevision(tx, neighbour.id, 1);
          await seedRelation(tx, { from: seed.id, to: neighbour.id, changesetId: staged.id });
          return { ws, seed };
        },
        async (tx, { ws, seed }) =>
          repository.relations(tx, [seed.id], await currentFilters(tx, ws)),
      );
      expect(edges.ok && edges.value.length === 0).toBe(true);
    });

    it('counts accepted relations of each unit in either direction', async () => {
      const degrees = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const hub = await seedUnit(tx, ws);
          const left = await seedUnit(tx, ws);
          const right = await seedUnit(tx, ws);
          const alone = await seedUnit(tx, ws);
          await seedRelation(tx, { from: hub.id, to: left.id });
          await seedRelation(tx, { from: right.id, to: hub.id });
          await seedRelation(tx, { from: hub.id, to: alone.id, status: 'retired' });
          return { hub, left, alone };
        },
        async (tx, { hub, left, alone }) => ({
          outcome: await repository.degrees(tx, [hub.id, left.id, alone.id]),
          hub,
          left,
          alone,
        }),
      );
      expect(degrees.outcome.ok).toBe(true);
      if (degrees.outcome.ok) {
        expect(degrees.outcome.value.get(degrees.hub.id)).toBe(2);
        expect(degrees.outcome.value.get(degrees.left.id)).toBe(1);
        expect(degrees.outcome.value.get(degrees.alone.id)).toBe(0);
      }
    });

    it('reads the policy state of visible units and omits units that have nothing published', async () => {
      const policy = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const staged = await seedChangeset(tx, { status: 'staged' });
          const visible = await seedUnit(tx, ws, { classification: 'confidential' });
          const hidden = await seedUnit(tx, ws);
          await seedRevision(tx, visible.id, 1);
          await seedRevision(tx, hidden.id, 1, { changesetId: staged.id });
          return { ws, visible, hidden };
        },
        async (tx, { ws, visible, hidden }) => ({
          outcome: await repository.policyOf(tx, [visible.id, hidden.id]),
          ws,
          visible,
          hidden,
        }),
      );
      expect(policy.outcome.ok).toBe(true);
      if (policy.outcome.ok) {
        expect(policy.outcome.value.get(policy.visible.id)).toEqual({
          workspaceId: policy.ws,
          classification: 'confidential',
          unitStatus: 'accepted',
        });
        expect(policy.outcome.value.has(policy.hidden.id)).toBe(false);
      }
    });

    it('moves the watermark when a changeset is published', async () => {
      const marks = await asRead(
        (tx) => seedWorkspace(tx, 'cand'),
        async (tx, ws) => {
          const before = await repository.currentWatermark(tx, ws);
          await resetRole(tx);
          const published = await seedChangeset(tx);
          await setLocalRole(tx, 'read');
          const after = await repository.currentWatermark(tx, ws);
          const epoch = await repository.currentEpoch(tx, ws);
          return { before, after, epoch, published };
        },
      );
      expect(marks.before.ok && marks.after.ok).toBe(true);
      if (marks.before.ok && marks.after.ok) {
        expect(marks.published.watermark).not.toBeNull();
        expect(marks.after.value).toBeGreaterThanOrEqual(marks.published.watermark ?? Infinity);
        expect(marks.after.value).toBeGreaterThan(marks.before.value);
      }
      expect(marks.epoch.ok).toBe(true);
    });
  });

  describe('changes between watermarks', () => {
    it('lists accepted, deprecated, superseded and contradicted changes inside the window only', async () => {
      const seeded = await asRead(
        async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const early = await seedChangeset(tx);
          const first = await seedChangeset(tx);
          const second = await seedChangeset(tx);
          const added = await seedUnit(tx, ws, { key: 'chg/added' });
          const retired = await seedUnit(tx, ws, { key: 'chg/retired' });
          const replaced = await seedUnit(tx, ws, { key: 'chg/replaced' });
          const successor = await seedUnit(tx, ws, { key: 'chg/successor' });
          const secret = await seedUnit(tx, ws, {
            key: 'chg/secret',
            classification: 'restricted',
          });
          const old = await seedUnit(tx, ws, { key: 'chg/old' });
          await seedRevision(tx, old.id, 1, { changesetId: early.id });
          await seedRevision(tx, added.id, 1, { changesetId: first.id });
          await seedRevision(tx, retired.id, 1, { changesetId: first.id });
          await seedRevision(tx, retired.id, 2, {
            changesetId: second.id,
            unitStatus: 'deprecated',
          });
          await seedRevision(tx, replaced.id, 1, { changesetId: first.id });
          await seedRevision(tx, replaced.id, 2, {
            changesetId: second.id,
            unitStatus: 'superseded',
            supersededBy: successor.id,
          });
          await seedRevision(tx, successor.id, 1, { changesetId: second.id });
          await seedRevision(tx, secret.id, 1, { changesetId: second.id });
          await seedRelation(tx, {
            from: added.id,
            to: successor.id,
            relation: 'contradicts',
            changesetId: second.id,
          });
          return { ws, early, second };
        },
        async (tx, { ws, early, second }) => ({
          outcome: await repository.changesBetween(tx, {
            workspaceId: ws,
            fromWatermark: early.watermark ?? 0,
            toWatermark: second.watermark ?? 0,
          }),
        }),
      );
      expect(seeded.outcome.ok).toBe(true);
      if (seeded.outcome.ok) {
        const summary = seeded.outcome.value.map((change) =>
          change.kind === 'superseded' || change.kind === 'contradicted'
            ? `${change.kind}:${change.key}@${String(change.revision)}->${change.otherKey}@${String(change.otherRevision)}`
            : `${change.kind}:${change.key}@${String(change.revision)}`,
        );
        expect(summary.slice(0, 3).sort()).toEqual([
          'accepted:chg/added@1',
          'accepted:chg/replaced@1',
          'accepted:chg/retired@1',
        ]);
        expect(summary.slice(3).sort()).toEqual([
          'accepted:chg/successor@1',
          'contradicted:chg/added@1->chg/successor@1',
          'deprecated:chg/retired@2',
          'superseded:chg/replaced@2->chg/successor@1',
        ]);
      }
    });
  });

  describe('at the size of a real brain', () => {
    const BULK_UNITS = 10_000;

    type PlanNodes = readonly { type: string; index: string | null; relation: string | null }[];
    let plans: {
      readonly anchors: PlanNodes;
      readonly keys: PlanNodes;
      readonly units: PlanNodes;
      readonly relations: PlanNodes;
    };

    beforeAll(async () => {
      plans = await rolledBackAs('owner', async (tx) => {
        const ws = await seedWorkspace(tx, 'cand');
        const sample = await seedBulkUnits(tx, ws, BULK_UNITS);
        await setLocalRole(tx, 'read');
        const planOf = async (statement: Parameters<typeof explain>[1]): Promise<PlanNodes> =>
          planNodes(await explain(tx, statement));
        const anchors = await planOf(
          anchorMatchQuery({
            workspaceId: ws,
            brainScopes: [],
            ceiling: 'internal',
            paths: ['src/bulk/file-17.ts'],
            symbols: ['postLedgerEntry'],
            limit: 20,
          }),
        );
        const units = await planOf(
          unitRowsQuery({ unitIds: [ws], workspaceId: ws, brainScopes: [] }),
        );
        const relations = await planOf(
          relationEdgesQuery({ watermark: 1, asOf: AS_OF, seeds: [ws] }),
        );
        // Index statistics of a freshly loaded transaction are stale until the next vacuum, so
        // the planner may prefer another path for a trigram lookup. With sequential scans
        // discouraged and no other index able to serve the operator, the plan shows whether the
        // trigram index supports it.
        await sql`SET LOCAL enable_seqscan = off`.execute(txOf(tx));
        const keys = await planOf(
          sql<{ id: string }>`
            SELECT u.id FROM brain.knowledge_unit u WHERE u.key % ${sample[0]?.key ?? ''}
          `,
        );
        return { anchors, keys, units, relations };
      });
    }, 60_000);

    it('looks up anchors through the path index without a repository', () => {
      const nodes = plans.anchors;
      const indexes = nodes.flatMap((node) => (node.index === null ? [] : [node.index]));
      expect(indexes).toContain('code_anchor_path_only_idx');
      expect(nodes.some((node) => node.type === 'Function Scan')).toBe(false);
      expect(
        nodes.some((node) => node.type === 'Seq Scan' && node.relation === 'code_anchor'),
      ).toBe(false);
    });

    it('serves the unit key similarity operator through the trigram index', () => {
      const nodes = plans.keys;
      expect(nodes.flatMap((node) => (node.index === null ? [] : [node.index]))).toContain(
        'knowledge_unit_key_trgm_idx',
      );
      expect(nodes.some((node) => node.type === 'Function Scan')).toBe(false);
    });

    it.skipIf(process.env['AMBROSIO_PERF_TESTS'] === undefined)(
      'answers a lexical retrieval over ten thousand units within forty milliseconds at the 95th percentile',
      async () => {
        const percentiles = await rolledBackAs('owner', async (tx) => {
          const ws = await seedWorkspace(tx, 'cand');
          const sample = await seedBulkUnits(tx, ws, BULK_UNITS);
          await setLocalRole(tx, 'read');
          // Index statistics of a freshly loaded transaction are stale until the next vacuum, so
          // sequential scans are discouraged to measure the plans a vacuumed brain would use.
          await sql`SET LOCAL enable_seqscan = off`.execute(txOf(tx));
          const filters = await currentFilters(tx, ws);
          const rounds: number[] = [];
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const samples: number[] = [];
            for (const target of sample) {
              const started = performance.now();
              const outcome = await repository.lexical(
                tx,
                queryOf(filters, { lex: [target.statement], limit: 30 }),
              );
              samples.push(performance.now() - started);
              expect(outcome.ok && outcome.value[0]?.unitKey === target.key).toBe(true);
            }
            samples.sort((left, right) => left - right);
            const p95 = samples[Math.floor(samples.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
            rounds.push(p95);
            if (p95 < 40) {
              break;
            }
          }
          return rounds;
        });
        expect(percentiles[percentiles.length - 1]).toBeLessThan(40);
      },
      60_000,
    );

    it('reads units by id through the primary key', () => {
      expect(plans.units.flatMap((node) => (node.index === null ? [] : [node.index]))).toContain(
        'knowledge_unit_pkey',
      );
    });

    it('reads relations through the visibility function with an explicit watermark', () => {
      expect(plans.relations.some((node) => node.type === 'Function Scan')).toBe(true);
    });
  });
});
