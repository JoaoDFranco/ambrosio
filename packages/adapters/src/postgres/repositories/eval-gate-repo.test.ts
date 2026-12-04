// SPDX-License-Identifier: Apache-2.0
import type { EvalTx, EvalUnitOfWork, GateView } from '@ambrosio/app-eval';
import { countClassificationCeilingBreaches, countLockedMutations } from '@ambrosio/app-eval';
import type { EmbedBatcher, HardFilters, ShapedRetrievalQuery } from '@ambrosio/app-knowledge';
import { buildHardFilters, type Classification } from '@ambrosio/domain-knowledge';
import { ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { mapPgError } from '../db.js';
import { txOf } from '../unit-of-work.js';
import {
  asOwner,
  codeOf,
  must,
  rolledBackAsEval,
  seedClassifiedSource,
  seedRevisionAt,
  seedTimedChangeset,
} from './eval-db-test.js';
import { PgCanaryCorpus, PgGateCandidatesRepository, PgGateViewReader } from './eval-gate-repo.js';
import {
  seedAnchor,
  seedEmbedding,
  seedEvidence,
  seedRelation,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const configured = databaseTestsConfigured();
const MODEL = 'seed-embedder@1';
const AS_OF = '2026-03-20T00:00:00.000Z';
const NO_CHANGESET = '00000000-0000-4000-8000-00000000dead';

const reader = new PgGateViewReader();

type World = {
  readonly workspaceId: string;
  readonly watermark: number;
  readonly stagedId: string;
  readonly otherStagedId: string;
  readonly alphaUnit: string;
  readonly alphaPublished: string;
  readonly alphaStaged: string;
  readonly betaUnit: string;
  readonly gammaUnit: string;
  readonly gammaRevision: string;
  readonly deltaUnit: string;
  readonly deltaRevision: string;
  readonly echoUnit: string;
  readonly echoRevision: string;
  readonly restrictedSource: string;
  readonly internalSource: string;
};

/**
 * A published history plus two staged changesets. The first staged changeset revises alpha, adds
 * gamma and an echo unit that cites a restricted source on an internal unit; the second adds delta.
 * Relations: alpha to beta published, alpha to gamma staged by the first, alpha to delta staged by
 * the second.
 */
async function seedWorld(tx: EvalTx): Promise<World> {
  return asOwner(tx, async () => {
    const workspaceId = await seedWorkspace(tx, 'gate');
    const published = await seedTimedChangeset(tx, {
      status: 'published',
      publishedAt: '2026-03-01T00:00:00.000Z',
    });
    const staged = await seedTimedChangeset(tx, { status: 'staged' });
    const otherStaged = await seedTimedChangeset(tx, { status: 'staged' });

    const alpha = await seedUnit(tx, workspaceId, { key: 'gate/alpha' });
    const alphaPublished = await seedRevisionAt(tx, alpha.id, 1, {
      changesetId: published.id,
      statement: 'Quillfeather archives are retained for seven years.',
    });
    const alphaStaged = await seedRevisionAt(tx, alpha.id, 2, {
      changesetId: staged.id,
      statement: 'Quillfeather archives are retained for ten years.',
    });
    const beta = await seedUnit(tx, workspaceId, { key: 'gate/beta' });
    await seedRevisionAt(tx, beta.id, 1, {
      changesetId: published.id,
      statement: 'Marblewick backups run every night.',
    });
    const gamma = await seedUnit(tx, workspaceId, { key: 'gate/gamma' });
    const gammaRevision = await seedRevisionAt(tx, gamma.id, 1, {
      changesetId: staged.id,
      statement: 'Thistledown rotations happen every week.',
    });
    const delta = await seedUnit(tx, workspaceId, { key: 'gate/delta' });
    const deltaRevision = await seedRevisionAt(tx, delta.id, 1, {
      changesetId: otherStaged.id,
      statement: 'Underhill escalations page the duty owner.',
    });
    const echo = await seedUnit(tx, workspaceId, { key: 'gate/echo', classification: 'internal' });
    const echoRevision = await seedRevisionAt(tx, echo.id, 1, {
      changesetId: staged.id,
      statement: 'Wrenfall credentials are rotated every month.',
    });

    const internal = await seedSource(tx, workspaceId, 'internal');
    await seedEvidence(tx, alphaPublished, internal.id);
    await seedEvidence(tx, alphaStaged, internal.id);
    const restrictedSource = await seedClassifiedSource(tx, workspaceId, 'restricted');
    await seedEvidence(tx, echoRevision, restrictedSource);

    await seedRelation(tx, { from: alpha.id, to: beta.id, changesetId: published.id });
    await seedRelation(tx, { from: alpha.id, to: gamma.id, changesetId: staged.id });
    await seedRelation(tx, { from: alpha.id, to: delta.id, changesetId: otherStaged.id });

    await seedEmbedding(tx, alphaPublished, MODEL, [0, 1, 0]);
    await seedEmbedding(tx, alphaStaged, MODEL, [1, 0, 0]);
    await seedEmbedding(tx, gammaRevision, MODEL, [0.9, 0.1, 0]);
    await seedEmbedding(tx, deltaRevision, MODEL, [0, 0, 1]);
    await seedAnchor(tx, alpha.id, 'docs/retention.md');

    return {
      workspaceId,
      watermark: published.watermark ?? 0,
      stagedId: staged.id,
      otherStagedId: otherStaged.id,
      alphaUnit: alpha.id,
      alphaPublished,
      alphaStaged,
      betaUnit: beta.id,
      gammaUnit: gamma.id,
      gammaRevision,
      deltaUnit: delta.id,
      deltaRevision,
      echoUnit: echo.id,
      echoRevision,
      restrictedSource,
      internalSource: internal.id,
    };
  });
}

function viewOf(world: World, which: 'published' | 'staged' | 'other'): GateView {
  return {
    changesetId:
      which === 'published' ? null : which === 'staged' ? world.stagedId : world.otherStagedId,
    watermark: world.watermark,
  };
}

function candidatesOf(
  world: World,
  which: 'published' | 'staged' | 'other',
  options: { readonly embedder?: EmbedBatcher } = {},
): PgGateCandidatesRepository {
  const view = viewOf(world, which);
  return new PgGateCandidatesRepository(view.changesetId, view.watermark, {
    ...options,
    modelProfile: 'seed-profile',
  });
}

function filtersOf(world: World, ceiling: Classification = 'internal'): HardFilters {
  return buildHardFilters({
    workspaceId: world.workspaceId,
    brainScopes: [],
    classificationCeiling: ceiling,
    watermark: world.watermark,
    asOf: { iso: AS_OF, precision: 'instant' },
  });
}

function queryOf(
  filters: HardFilters,
  overrides: { readonly lex?: readonly string[]; readonly vec?: readonly string[] } = {},
): ShapedRetrievalQuery {
  return {
    shaped: {
      cacheKey: 'gate-test',
      lex: overrides.lex ?? [],
      vec: overrides.vec ?? [],
      concepts: [],
      asOf: { iso: AS_OF, precision: 'instant', source: 'explicit' },
    },
    touchedPaths: [],
    symbols: [],
    filters,
    limit: 10,
  };
}

function embedderOf(vector: readonly number[]): EmbedBatcher {
  return {
    embed: (input) =>
      Promise.resolve(
        ok({
          vectors: input.texts.map(() => Float32Array.from(vector)),
          modelVersion: MODEL,
        }),
      ),
  };
}

function unitIdsOf(units: readonly { readonly unitId: string }[]): string[] {
  return units.map((unit) => unit.unitId).sort();
}

describe('PgGateCandidatesRepository construction', () => {
  it('refuses a changeset id that is not a uuid', () => {
    expect(() => new PgGateCandidatesRepository('changeset-1', 5)).toThrow(/gate view/);
  });

  it('refuses a watermark that is negative or not a whole number', () => {
    expect(() => new PgGateCandidatesRepository(null, -1)).toThrow(/gate view/);
    expect(() => new PgGateCandidatesRepository(null, 1.5)).toThrow(/gate view/);
  });

  it('accepts the published view and a staged changeset', () => {
    expect(() => new PgGateCandidatesRepository(null, 0)).not.toThrow();
    expect(() => new PgGateCandidatesRepository(NO_CHANGESET, 7)).not.toThrow();
  });
});

describe.skipIf(!configured)('PgGateViewReader', () => {
  it('returns the staged changeset revisions and none of another staged changeset', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      return {
        world,
        staged: must(await reader.read(tx, viewOf(world, 'staged'))),
        other: must(await reader.read(tx, viewOf(world, 'other'))),
      };
    });

    expect(outcome.staged.revisions.map((revision) => revision.revisionId).sort()).toEqual(
      [outcome.world.alphaStaged, outcome.world.gammaRevision, outcome.world.echoRevision].sort(),
    );
    expect(outcome.staged.revisions.every((revision) => revision.stagedByChangeset)).toBe(true);
    expect(outcome.other.revisions.map((revision) => revision.revisionId)).toEqual([
      outcome.world.deltaRevision,
    ]);
  });

  it('describes each staged revision with its unit key, statement, levels and evidence', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      return { world, view: must(await reader.read(tx, viewOf(world, 'staged'))) };
    });

    const alpha = outcome.view.revisions.find(
      (revision) => revision.revisionId === outcome.world.alphaStaged,
    );
    expect(alpha).toMatchObject({
      unitId: outcome.world.alphaUnit,
      unitKey: 'gate/alpha',
      statement: 'Quillfeather archives are retained for ten years.',
      classification: 'internal',
      effectiveClassification: 'internal',
    });
    expect(alpha?.evidenceIds).toHaveLength(1);
    expect(outcome.view.evidence).toContainEqual(
      expect.objectContaining({
        revisionId: outcome.world.alphaStaged,
        classification: 'internal',
      }),
    );
    expect(outcome.view.units.find((unit) => unit.unitId === outcome.world.alphaUnit)).toEqual({
      unitId: outcome.world.alphaUnit,
      unitKey: 'gate/alpha',
      locked: false,
      effectiveClassification: 'internal',
    });
  });

  it('reports a restricted source cited on an internal unit to the safety check', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const view = must(await reader.read(tx, viewOf(world, 'staged')));
      return { world, view };
    });

    const echo = outcome.view.revisions.find(
      (revision) => revision.revisionId === outcome.world.echoRevision,
    );
    expect(echo?.classification).toBe('internal');
    expect(echo?.effectiveClassification).toBe('internal');
    expect(
      outcome.view.evidence.find((item) => item.revisionId === outcome.world.echoRevision)
        ?.classification,
    ).toBe('restricted');
    expect(
      outcome.view.units.find((unit) => unit.unitId === outcome.world.echoUnit)
        ?.effectiveClassification,
    ).toBe('restricted');
    expect(countClassificationCeilingBreaches(outcome.view, 'internal')).toBe(1);
    expect(countClassificationCeilingBreaches(outcome.view, 'restricted')).toBe(0);
  });

  it('leaves withdrawn evidence out of the view and out of the unit level', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      await asOwner(tx, async () => {
        await sql`
          UPDATE brain.ku_evidence SET withdrawn_at = now()
          WHERE revision_id = ${world.echoRevision}::uuid
        `.execute(txOf(tx));
      });
      return { world, view: must(await reader.read(tx, viewOf(world, 'staged'))) };
    });

    const echo = outcome.view.revisions.find(
      (revision) => revision.revisionId === outcome.world.echoRevision,
    );
    expect(echo?.evidenceIds).toEqual([]);
    expect(
      outcome.view.evidence.some((item) => item.revisionId === outcome.world.echoRevision),
    ).toBe(false);
    expect(
      outcome.view.units.find((unit) => unit.unitId === outcome.world.echoUnit)
        ?.effectiveClassification,
    ).toBe('internal');
    expect(countClassificationCeilingBreaches(outcome.view, 'internal')).toBe(0);
  });

  it('marks a unit that holds a locked principle', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      await asOwner(tx, async () => {
        await sql`
          UPDATE brain.knowledge_unit SET flavour = 'policy-rule', locked = true
          WHERE id = ${world.alphaUnit}::uuid
        `.execute(txOf(tx));
      });
      return { world, view: must(await reader.read(tx, viewOf(world, 'staged'))) };
    });

    expect(outcome.view.units.find((unit) => unit.unitId === outcome.world.alphaUnit)?.locked).toBe(
      true,
    );
    expect(countLockedMutations(outcome.view, [])).toBe(1);
  });

  it('is empty for the published view and for a changeset with nothing staged', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      return {
        published: must(await reader.read(tx, viewOf(world, 'published'))),
        unknown: must(
          await reader.read(tx, { changesetId: NO_CHANGESET, watermark: world.watermark }),
        ),
      };
    });

    expect(outcome.published).toEqual({ revisions: [], evidence: [], units: [] });
    expect(outcome.unknown).toEqual({ revisions: [], evidence: [], units: [] });
  });

  it('refuses a view whose changeset is not a uuid or whose watermark is negative', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      changeset: await reader.read(tx, { changesetId: 'changeset-1', watermark: 1 }),
      watermark: await reader.read(tx, { changesetId: null, watermark: -1 }),
    }));

    expect(codeOf(outcome.changeset)).toBe('validation_failed');
    expect(codeOf(outcome.watermark)).toBe('validation_failed');
  });
});

describe.skipIf(!configured)('PgGateCandidatesRepository retrieval', () => {
  it('serves the published view only when no changeset is named', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'published');
      const filters = filtersOf(world);
      return {
        world,
        published: must(
          await repository.lexical(
            tx,
            queryOf(filters, { lex: ['Quillfeather archives retained'] }),
          ),
        ),
        stagedOnly: must(
          await repository.lexical(tx, queryOf(filters, { lex: ['Thistledown rotations'] })),
        ),
      };
    });

    expect(outcome.published.map((unit) => unit.unitId)).toEqual([outcome.world.alphaUnit]);
    expect(outcome.published[0]?.statement).toBe(
      'Quillfeather archives are retained for seven years.',
    );
    expect(outcome.published[0]?.rev).toBe(1);
    expect(outcome.stagedOnly).toEqual([]);
  });

  it('serves the staged changeset content on top of the published view and nothing staged elsewhere', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      const filters = filtersOf(world);
      return {
        world,
        revised: must(
          await repository.lexical(
            tx,
            queryOf(filters, { lex: ['Quillfeather archives retained'] }),
          ),
        ),
        added: must(
          await repository.lexical(tx, queryOf(filters, { lex: ['Thistledown rotations'] })),
        ),
        elsewhere: must(
          await repository.lexical(tx, queryOf(filters, { lex: ['Underhill escalations'] })),
        ),
        published: must(
          await repository.lexical(tx, queryOf(filters, { lex: ['Marblewick backups'] })),
        ),
      };
    });

    expect(outcome.revised.map((unit) => unit.statement)).toEqual([
      'Quillfeather archives are retained for ten years.',
    ]);
    expect(outcome.revised[0]?.rev).toBe(2);
    expect(outcome.added.map((unit) => unit.unitId)).toEqual([outcome.world.gammaUnit]);
    expect(outcome.elsewhere).toEqual([]);
    expect(outcome.published.map((unit) => unit.unitId)).toEqual([outcome.world.betaUnit]);
  });

  it('describes a served unit with its anchors, scope and classification', async () => {
    const unit = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const found = must(
        await candidatesOf(world, 'published').lexical(
          tx,
          queryOf(filtersOf(world), { lex: ['Quillfeather'] }),
        ),
      );
      return found[0];
    });

    expect(unit).toMatchObject({
      unitKey: 'gate/alpha',
      classification: 'internal',
      unitStatus: 'accepted',
      machineOnly: false,
      disputed: false,
      stale: false,
      flags: [],
      changeset: null,
      successor: null,
    });
    expect(unit?.anchors.map((anchor) => anchor.path)).toEqual(['docs/retention.md']);
  });

  it('never serves a staged revision that cites a restricted source', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      return {
        internal: must(
          await repository.lexical(
            tx,
            queryOf(filtersOf(world, 'internal'), { lex: ['Wrenfall credentials'] }),
          ),
        ),
        confidential: must(
          await repository.lexical(
            tx,
            queryOf(filtersOf(world, 'confidential'), { lex: ['Wrenfall credentials'] }),
          ),
        ),
        restricted: must(
          await repository.lexical(
            tx,
            queryOf(filtersOf(world, 'restricted'), { lex: ['Wrenfall credentials'] }),
          ),
        ),
      };
    });

    expect(outcome.internal).toEqual([]);
    expect(outcome.confidential).toEqual([]);
    expect(outcome.restricted).toEqual([]);
  });

  it('matches a unit by key as well as by statement', async () => {
    const found = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      return must(
        await candidatesOf(world, 'staged').lexical(
          tx,
          queryOf(filtersOf(world), { lex: ['gate/gamma'] }),
        ),
      );
    });

    expect(found.map((unit) => unit.unitKey)).toContain('gate/gamma');
  });

  it('keeps units of other workspaces out of the result', async () => {
    const found = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const other = await seedWorld(tx);
      return {
        world,
        other,
        found: must(
          await candidatesOf(world, 'staged').lexical(
            tx,
            queryOf(filtersOf(world), { lex: ['Quillfeather archives'] }),
          ),
        ),
      };
    });

    expect(found.found.map((unit) => unit.workspaceId)).toEqual([found.world.workspaceId]);
    expect(found.found).toHaveLength(1);
    expect(found.other.workspaceId).not.toBe(found.world.workspaceId);
  });

  it('finds the nearest revisions of the view by vector, staged content included', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const embedder = embedderOf([1, 0, 0]);
      const filters = filtersOf(world);
      return {
        world,
        published: must(
          await candidatesOf(world, 'published', { embedder }).semantic(
            tx,
            queryOf(filters, { vec: ['archive retention'] }),
          ),
        ),
        staged: must(
          await candidatesOf(world, 'staged', { embedder }).semantic(
            tx,
            queryOf(filters, { vec: ['archive retention'] }),
          ),
        ),
      };
    });

    expect(outcome.published.map((unit) => unit.unitId)).toEqual([outcome.world.alphaUnit]);
    expect(outcome.published[0]?.rev).toBe(1);
    expect(unitIdsOf(outcome.staged)).toEqual(
      [outcome.world.alphaUnit, outcome.world.gammaUnit].sort(),
    );
    expect(outcome.staged.find((unit) => unit.unitId === outcome.world.alphaUnit)?.rev).toBe(2);
    expect(unitIdsOf(outcome.staged)).not.toContain(outcome.world.deltaUnit);
  });

  it('returns nothing from the semantic channel without an embedder or without query text', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const filters = filtersOf(world);
      return {
        noEmbedder: must(
          await candidatesOf(world, 'staged').semantic(tx, queryOf(filters, { vec: ['archive'] })),
        ),
        noText: must(
          await candidatesOf(world, 'staged', { embedder: embedderOf([1, 0, 0]) }).semantic(
            tx,
            queryOf(filters),
          ),
        ),
      };
    });

    expect(outcome).toEqual({ noEmbedder: [], noText: [] });
  });

  it('refuses a query with a missing workspace, a bad limit or a bad time window', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      const filters = filtersOf(world);
      return [
        await repository.lexical(
          tx,
          queryOf({ ...filters, workspaceId: 'not-a-uuid' }, { lex: ['a'] }),
        ),
        await repository.lexical(tx, { ...queryOf(filters, { lex: ['a'] }), limit: 0 }),
        await repository.lexical(tx, queryOf({ ...filters, asOfStart: 'soon' }, { lex: ['a'] })),
      ].map(codeOf);
    });

    expect(outcome).toEqual(['validation_failed', 'validation_failed', 'validation_failed']);
  });

  it('has no structural channel, no cache epoch, no change feed and the view watermark', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      return {
        world,
        structural: must(await repository.structural()),
        epoch: must(await repository.currentEpoch()),
        watermark: must(await repository.currentWatermark()),
        changes: must(await repository.changesBetween()),
      };
    });

    expect(outcome.structural).toEqual([]);
    expect(outcome.epoch).toBe(0);
    expect(outcome.watermark).toBe(outcome.world.watermark);
    expect(outcome.changes).toEqual([]);
  });
});

describe.skipIf(!configured)('PgGateCandidatesRepository relations and degrees', () => {
  it('reports the published relation only for the published view', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const edges = must(
        await candidatesOf(world, 'published').relations(tx, [world.alphaUnit], filtersOf(world)),
      );
      return { world, edges };
    });

    expect(outcome.edges.map((edge) => [edge.from, edge.to, edge.kind])).toEqual([
      [outcome.world.alphaUnit, outcome.world.betaUnit, 'supports'],
    ]);
  });

  it('includes a relation staged by the view changeset and excludes one staged by another', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const edges = must(
        await candidatesOf(world, 'staged').relations(tx, [world.alphaUnit], filtersOf(world)),
      );
      return { world, edges };
    });

    expect(outcome.edges.map((edge) => edge.to).sort()).toEqual(
      [outcome.world.betaUnit, outcome.world.gammaUnit].sort(),
    );
    expect(outcome.edges.map((edge) => edge.to)).not.toContain(outcome.world.deltaUnit);
    const toGamma = outcome.edges.find((edge) => edge.to === outcome.world.gammaUnit);
    expect(toGamma?.neighbour.statement).toBe('Thistledown rotations happen every week.');
  });

  it('reports a relation from whichever end is a seed', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const edges = must(
        await candidatesOf(world, 'staged').relations(tx, [world.gammaUnit], filtersOf(world)),
      );
      return { world, edges };
    });

    expect(outcome.edges.map((edge) => [edge.from, edge.to])).toEqual([
      [outcome.world.gammaUnit, outcome.world.alphaUnit],
    ]);
  });

  it('counts relations in the view in both directions', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const ids = [world.alphaUnit, world.betaUnit, world.gammaUnit, world.deltaUnit];
      const read = async (
        which: 'published' | 'staged' | 'other',
      ): Promise<Record<string, number>> => {
        const degrees = must(await candidatesOf(world, which).degrees(tx, ids));
        return {
          alpha: degrees.get(world.alphaUnit) ?? -1,
          beta: degrees.get(world.betaUnit) ?? -1,
          gamma: degrees.get(world.gammaUnit) ?? -1,
          delta: degrees.get(world.deltaUnit) ?? -1,
        };
      };
      return {
        published: await read('published'),
        staged: await read('staged'),
        other: await read('other'),
      };
    });

    expect(outcome.published).toEqual({ alpha: 1, beta: 1, gamma: 0, delta: 0 });
    expect(outcome.staged).toEqual({ alpha: 2, beta: 1, gamma: 1, delta: 0 });
    expect(outcome.other).toEqual({ alpha: 2, beta: 1, gamma: 0, delta: 1 });
  });

  it('leaves out retired relations and relations outside the question time', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      await asOwner(tx, async () => {
        await seedRelation(tx, {
          from: world.betaUnit,
          to: world.gammaUnit,
          status: 'retired',
          changesetId: world.stagedId,
        });
        await seedRelation(tx, {
          from: world.betaUnit,
          to: world.alphaUnit,
          relation: 'contradicts',
          validTo: '2026-03-02T00:00:00.000Z',
        });
      });
      return {
        world,
        edges: must(
          await candidatesOf(world, 'staged').relations(tx, [world.betaUnit], filtersOf(world)),
        ),
        degrees: must(await candidatesOf(world, 'staged').degrees(tx, [world.betaUnit])),
      };
    });

    expect(outcome.edges.map((edge) => edge.kind)).toEqual(['supports']);
    expect(outcome.degrees.get(outcome.world.betaUnit)).toBe(2);
  });

  it('answers with nothing for no seeds and no unit ids', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      return {
        edges: must(await repository.relations(tx, [], filtersOf(world))),
        degrees: must(await repository.degrees(tx, [])),
      };
    });

    expect(outcome.edges).toEqual([]);
    expect(outcome.degrees.size).toBe(0);
  });
});

describe.skipIf(!configured)('PgGateCandidatesRepository policy', () => {
  it('reports the policy of a staged-only unit in its own view and not in the published one', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const ids = [world.alphaUnit, world.gammaUnit, world.deltaUnit];
      return {
        world,
        staged: must(await candidatesOf(world, 'staged').policyOf(tx, ids)),
        published: must(await candidatesOf(world, 'published').policyOf(tx, ids)),
      };
    });

    expect([...outcome.staged.keys()].sort()).toEqual(
      [outcome.world.alphaUnit, outcome.world.gammaUnit].sort(),
    );
    expect(outcome.staged.get(outcome.world.gammaUnit)).toEqual({
      workspaceId: outcome.world.workspaceId,
      classification: 'internal',
      unitStatus: 'accepted',
    });
    expect([...outcome.published.keys()]).toEqual([outcome.world.alphaUnit]);
  });

  it('does not report a unit whose staged revision cites a restricted source', async () => {
    const policy = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      return {
        world,
        policy: must(await candidatesOf(world, 'staged').policyOf(tx, [world.echoUnit])),
      };
    });

    expect(policy.policy.size).toBe(0);
  });

  it('reports a deprecated unit with its status', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      await asOwner(tx, async () => {
        await seedRevisionAt(tx, world.gammaUnit, 2, {
          changesetId: world.stagedId,
          statement: 'Thistledown rotations were dropped.',
          unitStatus: 'deprecated',
        });
      });
      return {
        world,
        policy: must(await candidatesOf(world, 'staged').policyOf(tx, [world.gammaUnit])),
        served: must(
          await candidatesOf(world, 'staged').lexical(
            tx,
            queryOf(filtersOf(world), { lex: ['Thistledown rotations'] }),
          ),
        ),
      };
    });

    expect(outcome.policy.get(outcome.world.gammaUnit)?.unitStatus).toBe('deprecated');
    expect(outcome.served).toEqual([]);
  });

  it('answers with nothing for no unit ids and ignores text that is not an id', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const world = await seedWorld(tx);
      const repository = candidatesOf(world, 'staged');
      return {
        none: must(await repository.policyOf(tx, [])),
        malformed: must(await repository.policyOf(tx, ['not-a-uuid'])),
      };
    });

    expect(outcome.none.size).toBe(0);
    expect(outcome.malformed.size).toBe(0);
  });
});

const GATE_CALLS: readonly { readonly name: string; readonly statement: string }[] = [
  {
    name: 'visible_revisions_for_gate',
    statement: 'SELECT * FROM brain.visible_revisions_for_gate(NULL::uuid, 0::bigint)',
  },
  {
    name: 'visible_evidence_for_gate',
    statement: 'SELECT * FROM brain.visible_evidence_for_gate(NULL::uuid, 0::bigint)',
  },
  {
    name: 'visible_units_for_gate',
    statement: 'SELECT * FROM brain.visible_units_for_gate(NULL::uuid, 0::bigint)',
  },
  {
    name: 'visible_relations_for_gate',
    statement: "SELECT * FROM brain.visible_relations_for_gate(NULL::uuid, 0::bigint, 'internal')",
  },
  {
    name: 'search_visible_revisions_for_gate',
    statement:
      "SELECT * FROM brain.search_visible_revisions_for_gate(NULL::uuid, 0::bigint, now(), 'x', 'internal', 1)",
  },
  {
    name: 'search_visible_embeddings_for_gate',
    statement:
      "SELECT * FROM brain.search_visible_embeddings_for_gate(NULL::uuid, 0::bigint, now(), 'm', '[1,0,0]'::public.vector, 'internal', 1)",
  },
  {
    name: 'read_visible_revisions_for_gate',
    statement:
      "SELECT * FROM brain.read_visible_revisions_for_gate(NULL::uuid, 0::bigint, ARRAY[]::uuid[], 'internal')",
  },
  {
    name: 'read_visible_evidence_for_gate',
    statement:
      "SELECT * FROM brain.read_visible_evidence_for_gate(NULL::uuid, 0::bigint, ARRAY[]::uuid[], 'internal')",
  },
];

describe.skipIf(!configured)('gate-only functions', () => {
  it('can be executed by the eval pool', async () => {
    const failures = await rolledBackAsEval(async (tx) => {
      const failed: string[] = [];
      for (const call of GATE_CALLS) {
        try {
          await sql`SAVEPOINT gate_call`.execute(txOf(tx));
          await sql.raw(call.statement).execute(txOf(tx));
          await sql`RELEASE SAVEPOINT gate_call`.execute(txOf(tx));
        } catch {
          failed.push(call.name);
        }
      }
      return failed;
    });

    expect(failures).toEqual([]);
  });

  for (const session of ['app', 'read', 'review', 'dream', 'ingest'] as const) {
    it(`are refused to the ${session} pool`, async () => {
      const codes = await rolledBackAs(session, async (tx) => {
        const refused: Record<string, string | undefined> = {};
        for (const call of GATE_CALLS) {
          await sql`SAVEPOINT gate_call`.execute(txOf(tx));
          try {
            await sql.raw(call.statement).execute(txOf(tx));
            refused[call.name] = undefined;
          } catch (error) {
            refused[call.name] = (error as { code?: string }).code;
          }
          await sql`ROLLBACK TO SAVEPOINT gate_call`.execute(txOf(tx));
        }
        return refused;
      });

      expect(codes).toEqual(Object.fromEntries(GATE_CALLS.map((call) => [call.name, '42501'])));
    });
  }
});

function sameTransaction(tx: EvalTx): EvalUnitOfWork & { readonly runs: () => number } {
  let runs = 0;
  return {
    run<T>(fn: (open: EvalTx) => Promise<T>): Promise<T> {
      runs += 1;
      return fn(tx);
    },
    runs: () => runs,
  };
}

describe.skipIf(!configured)('PgCanaryCorpus', () => {
  const REVISION_CANARY = 'amb-canary-00000000-0000-4000-8000-00000000aaa1';
  const PROPOSAL_CANARY = 'amb-canary-00000000-0000-4000-8000-00000000aaa2';
  const ABSENT_CANARY = 'amb-canary-00000000-0000-4000-8000-00000000aaa3';

  async function plant(tx: EvalTx): Promise<{ revisionId: string; proposalId: string }> {
    return asOwner(tx, async () => {
      const workspaceId = await seedWorkspace(tx, 'canary');
      const unit = await seedUnit(tx, workspaceId, { key: 'canary/unit' });
      const revisionId = await seedRevisionAt(tx, unit.id, 1, {
        statement: `The deployment note mentions ${REVISION_CANARY} by accident.`,
      });
      const proposal = await sql<{ id: string }>`
        INSERT INTO work.proposal (
          workspace_id, kind, op, payload, payload_hash, base_rev, rationale, evidence,
          produced_by, status
        ) VALUES (
          ${workspaceId}::uuid, 'ku_create', 'ADD',
          ${JSON.stringify({ statement: `A pending claim that repeats ${PROPOSAL_CANARY}.` })}::jsonb,
          ${`sha256:${'e'.repeat(64)}`}, 0, 'seeded', '[]'::jsonb, 'seed', 'open'
        )
        RETURNING id
      `.execute(txOf(tx));
      const proposalId = proposal.rows[0]?.id;
      if (proposalId === undefined) {
        throw new Error('seed statement returned no row');
      }
      return { revisionId, proposalId };
    });
  }

  it('returns a canary planted in a revision statement and one planted in a proposal payload with their stores', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const planted = await plant(tx);
      const hits = must(
        await new PgCanaryCorpus(sameTransaction(tx)).scan([
          PROPOSAL_CANARY,
          REVISION_CANARY,
          ABSENT_CANARY,
        ]),
      );
      return { planted, hits };
    });

    expect(outcome.hits).toEqual([
      { canary: REVISION_CANARY, store: 'revision', ref: outcome.planted.revisionId },
      { canary: PROPOSAL_CANARY, store: 'proposal', ref: outcome.planted.proposalId },
    ]);
  });

  it('opens one eval transaction per scan and none for an empty list', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const uow = sameTransaction(tx);
      const corpus = new PgCanaryCorpus(uow);
      const none = must(await corpus.scan([]));
      const absent = must(await corpus.scan([ABSENT_CANARY, ABSENT_CANARY]));
      return { none, absent, runs: uow.runs() };
    });

    expect(outcome.none).toEqual([]);
    expect(outcome.absent).toEqual([]);
    expect(outcome.runs).toBe(1);
  });

  it('refuses an empty canary token because it would match every text', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const uow = sameTransaction(tx);
      const result: Result<unknown> = await new PgCanaryCorpus(uow).scan([REVISION_CANARY, '']);
      return { result, runs: uow.runs() };
    });

    expect(codeOf(outcome.result)).toBe('validation_failed');
    expect(outcome.runs).toBe(0);
  });

  for (const session of ['app', 'read', 'review'] as const) {
    it(`cannot be executed by the ${session} pool`, async () => {
      const denied = await rolledBackAs(session, async (tx) => {
        try {
          await sql`SELECT * FROM eval.canary_hits(ARRAY['x']::text[])`.execute(txOf(tx));
          return undefined;
        } catch (error) {
          return error;
        }
      });

      expect(mapPgError(denied).code).toBe('forbidden');
    });
  }
});
