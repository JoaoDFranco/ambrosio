// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { DecisionEdge } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgDecisionGraphRepository } from './decision-graph-repo.js';
import {
  HeldRollback,
  createGate,
  seedChangeset,
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
  settlesWithin,
} from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const CREATED = '2026-05-01T00:00:00.000Z';

type Node = {
  readonly id: string;
  readonly key: string;
  readonly evidenceId: string;
  readonly workspaceId: string;
};

async function seedNode(
  tx: Tx,
  workspaceId: string,
  options: {
    readonly key?: string;
    readonly classification?: string;
    readonly flavour?: string;
    readonly statement?: string;
  } = {},
): Promise<Node> {
  const unit = await seedUnit(tx, workspaceId, {
    ...(options.key === undefined ? {} : { key: options.key }),
    ...(options.classification === undefined ? {} : { classification: options.classification }),
    ...(options.flavour === undefined ? {} : { flavour: options.flavour }),
  });
  const changeset = await seedChangeset(tx);
  const revisionId = await seedRevision(tx, unit.id, 1, {
    changesetId: changeset.id,
    statement: options.statement ?? `Decision recorded for ${unit.key}`,
  });
  const source = await seedSource(tx, workspaceId);
  await seedEvidence(tx, revisionId, source.id);
  const evidence = await sql<{ id: string }>`
    SELECT id FROM brain.ku_evidence WHERE revision_id = ${revisionId}::uuid
  `.execute(txOf(tx));
  const evidenceId = evidence.rows[0]?.id;
  if (evidenceId === undefined) {
    throw new Error('seeded evidence is missing');
  }
  return { id: unit.id, key: unit.key, evidenceId, workspaceId };
}

function edgeOf(from: Node, to: Node, overrides: Partial<DecisionEdge> = {}): DecisionEdge {
  return {
    id: randomUUID(),
    workspaceId: from.workspaceId,
    fromUnitId: from.id,
    toUnitId: to.id,
    causalKind: 'CAUSED',
    rationale: 'The earlier decision forced this one',
    evidenceId: from.evidenceId,
    createdAt: CREATED,
    ...overrides,
  };
}

describe('PgDecisionGraphRepository argument checks', () => {
  const graph = new PgDecisionGraphRepository();
  const node: Node = {
    id: '00000000-0000-4000-8000-00000000a001',
    key: 'decisions/a',
    evidenceId: '00000000-0000-4000-8000-00000000a002',
    workspaceId: '00000000-0000-4000-8000-00000000a003',
  };

  it('refuses a self-loop before any SQL runs', async () => {
    const result = await graph.insertEdge(NO_TX, edgeOf(node, node, { toUnitId: node.id }));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses an edge without a rationale', async () => {
    const other = { ...node, id: '00000000-0000-4000-8000-00000000a004' };
    const result = await graph.insertEdge(NO_TX, edgeOf(node, other, { rationale: '   ' }));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a trace deeper than ten hops', async () => {
    const result = await graph.trace(NO_TX, {
      unitKey: 'decisions/a',
      maxHops: 11,
      ceiling: 'internal',
      watermark: null,
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgDecisionGraphRepository', () => {
  const graph = new PgDecisionGraphRepository();

  it('refuses an edge that closes a cycle across several edges', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const a = await seedNode(tx, workspaceId);
      const b = await seedNode(tx, workspaceId);
      const c = await seedNode(tx, workspaceId);
      await setLocalRole(tx, 'review');
      const first = await graph.insertEdge(tx, edgeOf(a, b));
      const second = await graph.insertEdge(tx, edgeOf(b, c));
      const closing = await graph.insertEdge(tx, edgeOf(c, a));
      const stored = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM brain.decision_edge
        WHERE from_unit_id = ANY (${[a.id, b.id, c.id]}::uuid[])
      `.execute(txOf(tx));
      return { first, second, closing, stored: stored.rows[0]?.count };
    });
    expect(outcome.first.ok && outcome.second.ok).toBe(true);
    expect(!outcome.closing.ok && outcome.closing.error.code).toBe('conflict');
    expect(!outcome.closing.ok && outcome.closing.error.details?.['reason']).toBe(
      'causal_cycle_detected',
    );
    expect(outcome.stored).toBe(2);
  });

  it('stores a repeated edge once', async () => {
    const count = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const a = await seedNode(tx, workspaceId);
      const b = await seedNode(tx, workspaceId);
      await setLocalRole(tx, 'review');
      await graph.insertEdge(tx, edgeOf(a, b));
      await graph.insertEdge(tx, edgeOf(a, b));
      const stored = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM brain.decision_edge WHERE from_unit_id = ${a.id}::uuid
      `.execute(txOf(tx));
      return stored.rows[0]?.count;
    });
    expect(count).toBe(1);
  });

  it('lists every edge reachable through other edges', async () => {
    const ids = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const [a, b, c, d] = [
        await seedNode(tx, workspaceId),
        await seedNode(tx, workspaceId),
        await seedNode(tx, workspaceId),
        await seedNode(tx, workspaceId),
      ] as [Node, Node, Node, Node];
      await setLocalRole(tx, 'review');
      await graph.insertEdge(tx, edgeOf(a, b));
      await graph.insertEdge(tx, edgeOf(b, c));
      await graph.insertEdge(tx, edgeOf(d, c));
      const touching = await graph.edgesTouching(tx, [a.id]);
      return touching.ok ? touching.value.map((edge) => edge.fromUnitId).sort() : [];
    });
    expect(ids).toHaveLength(3);
  });

  it('traces upstream and downstream chains with the shortest path to each unit', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const a = await seedNode(tx, workspaceId, { key: 'decisions/origin' });
      const b = await seedNode(tx, workspaceId, { key: 'decisions/middle' });
      const c = await seedNode(tx, workspaceId, { key: 'decisions/outcome' });
      await setLocalRole(tx, 'review');
      await graph.insertEdge(tx, edgeOf(a, b));
      await graph.insertEdge(tx, edgeOf(b, c, { causalKind: 'INFLUENCED' }));
      await setLocalRole(tx, 'read');
      const query = { maxHops: 5, ceiling: 'internal', watermark: null } as const;
      return {
        up: await graph.trace(tx, { ...query, unitKey: 'decisions/outcome' }),
        down: await graph.impact(tx, { ...query, unitKey: 'decisions/origin' }),
      };
    });
    expect(outcome.up.ok && outcome.up.value.direction).toBe('upstream');
    expect(outcome.up.ok && outcome.up.value.nodes).toEqual([
      {
        unitKey: 'decisions/middle',
        depth: 1,
        path: ['decisions/outcome', 'decisions/middle'],
        causalKind: 'INFLUENCED',
      },
      {
        unitKey: 'decisions/origin',
        depth: 2,
        path: ['decisions/outcome', 'decisions/middle', 'decisions/origin'],
        causalKind: 'CAUSED',
      },
    ]);
    expect(outcome.down.ok && outcome.down.value.nodes.map((node) => node.unitKey)).toEqual([
      'decisions/middle',
      'decisions/outcome',
    ]);
  });

  it('stops a trace at maxHops', async () => {
    const keys = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const chain: Node[] = [];
      for (let index = 0; index < 4; index += 1) {
        chain.push(await seedNode(tx, workspaceId, { key: `decisions/hop-${index}` }));
      }
      await setLocalRole(tx, 'review');
      for (let index = 0; index + 1 < chain.length; index += 1) {
        const from = chain[index];
        const to = chain[index + 1];
        if (from !== undefined && to !== undefined) {
          await graph.insertEdge(tx, edgeOf(from, to));
        }
      }
      await setLocalRole(tx, 'read');
      const result = await graph.impact(tx, {
        unitKey: 'decisions/hop-0',
        maxHops: 2,
        ceiling: 'internal',
        watermark: null,
      });
      return result.ok ? result.value.nodes.map((node) => node.unitKey) : [];
    });
    expect(keys).toEqual(['decisions/hop-1', 'decisions/hop-2']);
  });

  it('hides a confidential unit in the middle of a chain under an internal ceiling', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const a = await seedNode(tx, workspaceId, { key: 'decisions/open-a' });
      const hidden = await seedNode(tx, workspaceId, {
        key: 'decisions/hidden',
        classification: 'confidential',
      });
      const c = await seedNode(tx, workspaceId, { key: 'decisions/open-c' });
      await setLocalRole(tx, 'review');
      await graph.insertEdge(tx, edgeOf(a, hidden));
      await graph.insertEdge(tx, edgeOf(hidden, c));
      await setLocalRole(tx, 'read');
      const base = { unitKey: 'decisions/open-a', maxHops: 5, watermark: null } as const;
      return {
        internal: await graph.impact(tx, { ...base, ceiling: 'internal' }),
        confidential: await graph.impact(tx, { ...base, ceiling: 'confidential' }),
      };
    });
    expect(outcome.internal.ok && outcome.internal.value.nodes).toEqual([]);
    expect(outcome.confidential.ok && outcome.confidential.value.nodes).toHaveLength(2);
  });

  it('reports a unit that the ceiling hides as not found', async () => {
    const code = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      await seedNode(tx, workspaceId, { key: 'decisions/secret', classification: 'confidential' });
      await setLocalRole(tx, 'read');
      const result = await graph.trace(tx, {
        unitKey: 'decisions/secret',
        maxHops: 3,
        ceiling: 'internal',
        watermark: null,
      });
      return result.ok ? null : result.error.code;
    });
    expect(code).toBe('not_found');
  });

  it('answers an eight-hop trace quickly', async () => {
    const elapsed = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const chain: Node[] = [];
      for (let index = 0; index < 9; index += 1) {
        chain.push(await seedNode(tx, workspaceId, { key: `decisions/long-${index}` }));
      }
      await setLocalRole(tx, 'review');
      for (let index = 0; index + 1 < chain.length; index += 1) {
        const from = chain[index];
        const to = chain[index + 1];
        if (from !== undefined && to !== undefined) {
          await graph.insertEdge(tx, edgeOf(from, to));
        }
      }
      await setLocalRole(tx, 'read');
      const query = {
        unitKey: 'decisions/long-0',
        maxHops: 8,
        ceiling: 'internal',
        watermark: null,
      } as const;
      await graph.impact(tx, query);
      const started = performance.now();
      const result = await graph.impact(tx, query);
      const took = performance.now() - started;
      expect(result.ok && result.value.nodes).toHaveLength(8);
      return took;
    });
    expect(elapsed).toBeLessThan(100);
  });

  it('marks withdrawn units stale and returns their dependants with origin support', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const cause = await seedNode(tx, workspaceId);
      const effect = await seedNode(tx, workspaceId);
      await setLocalRole(tx, 'review');
      await graph.insertEdge(tx, edgeOf(cause, effect));
      const loaded = await graph.dependantsGraph(tx, {
        seedUnitIds: [cause.id],
        withdrawnSourceIds: [],
      });
      const marked = await graph.markUpstreamWithdrawn(tx, [effect.id], CREATED);
      const confidence = await sql<{ confidence: string }>`
        SELECT confidence FROM brain.knowledge_unit WHERE id = ${effect.id}::uuid
      `.execute(txOf(tx));
      return { loaded, marked, confidence: confidence.rows[0]?.confidence, cause, effect };
    });
    expect(outcome.marked.ok).toBe(true);
    expect(outcome.confidence).toBe('stale');
    expect(outcome.loaded.ok && outcome.loaded.value.dependants.get(outcome.cause.id)).toEqual([
      outcome.effect.id,
    ]);
    expect(
      outcome.loaded.ok && outcome.loaded.value.originsByUnit.get(outcome.effect.id),
    ).toHaveLength(1);
  });

  it('finds decision precedents by scenario text and ignores other flavours', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const statement = 'Adopt optimistic locking for the shared ledger';
      const decision = await seedNode(tx, workspaceId, { flavour: 'decision', statement });
      const fact = await seedNode(tx, workspaceId, { flavour: 'fact', statement });
      expect(fact.id).not.toBe(decision.id);
      await setLocalRole(tx, 'read');
      const scoped = new PgDecisionGraphRepository({ workspaceId });
      const result = await scoped.precedentCandidates(tx, {
        scenario: 'optimistic locking for the shared ledger',
        ceiling: 'internal',
        limit: 5,
      });
      return { result, decision, fact };
    });
    expect(outcome.result.ok && outcome.result.value.lexical).toEqual([outcome.decision.id]);
    expect(outcome.result.ok && outcome.result.value.vector).toEqual([]);
  });

  it('lets only one of two concurrent edges that would form a cycle commit', async () => {
    const url = ownerTestDatabaseUrl();
    if (url === undefined) {
      throw new Error('owner database url is not configured');
    }
    const setup = createDatabase({ connectionString: url });
    const holderHandle = createDatabase({ connectionString: url });
    const racerHandle = createDatabase({ connectionString: url });
    try {
      const setupUow = new PgUnitOfWork(setup.db);
      const { a, b } = await setupUow.run(async (tx) => {
        const workspaceId = await seedWorkspace(tx, `decisions-race-${Date.now()}`);
        return { a: await seedNode(tx, workspaceId), b: await seedNode(tx, workspaceId) };
      });
      const inserted = createGate();
      const release = createGate();
      const holder = new PgUnitOfWork(holderHandle.db).run(async (tx) => {
        await setLocalRole(tx, 'review');
        await graph.lockUnits(tx, [a.id, b.id]);
        const result = await graph.insertEdge(tx, edgeOf(a, b));
        inserted.open();
        await release.passed;
        return result;
      });
      await inserted.passed;
      const racer = new PgUnitOfWork(racerHandle.db)
        .run(async (tx) => {
          await setLocalRole(tx, 'review');
          const locked = await graph.lockUnits(tx, [a.id, b.id]);
          const result = await graph.insertEdge(tx, edgeOf(b, a));
          throw new HeldRollback({ locked, result });
        })
        .catch((error: unknown) => {
          if (error instanceof HeldRollback) {
            return error.outcome as {
              locked: { ok: boolean };
              result: { ok: boolean; error?: { details?: Record<string, unknown> } };
            };
          }
          throw error;
        });
      expect(await settlesWithin(racer, 400)).toBe(false);
      release.open();
      expect((await holder).ok).toBe(true);
      const raced = await racer;
      expect(raced.result.ok).toBe(false);
      expect(raced.result.error?.details?.['reason']).toBe('causal_cycle_detected');
    } finally {
      await setup.close();
      await holderHandle.close();
      await racerHandle.close();
    }
  });

  it('fails with a permission error on a pool that cannot write edges', async () => {
    const code = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'decisions');
      const a = await seedNode(tx, workspaceId);
      const b = await seedNode(tx, workspaceId);
      await setLocalRole(tx, 'read');
      const result = await graph.insertEdge(tx, edgeOf(a, b));
      return result.ok ? null : result.error.code;
    });
    expect(code).toBe('forbidden');
  });
});
