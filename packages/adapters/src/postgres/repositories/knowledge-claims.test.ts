// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { ClaimCheckRow } from '@ambrosio/app-knowledge';
import { describe, expect, it } from 'vitest';

import {
  PgAnchorRepository,
  PgClaimCheckRepository,
  PgSweepRunRepository,
} from './knowledge-claims.js';
import { seedUnit, seedWorkspace } from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const AT = '2026-06-01T10:00:00.000Z';
const SHA = 'a'.repeat(40);

let counter = 0;

function uuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0xc1a000 + counter).toString(16).padStart(12, '0')}`;
}

function checkOf(unitId: string, overrides: Partial<ClaimCheckRow> = {}): ClaimCheckRow {
  return {
    id: uuid(),
    unitId,
    method: 'deterministic',
    sha: SHA,
    result: 'verified',
    verdictJson: { note: 'anchor matched' },
    at: AT,
    ...overrides,
  };
}

describe('PgClaimCheckRepository argument checks', () => {
  it('refuses a verified check that carries no commit before it reaches the database', async () => {
    const result = await new PgClaimCheckRepository().insert(NO_TX, checkOf(uuid(), { sha: null }));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a claim check whose unit id is not a UUID', async () => {
    const result = await new PgClaimCheckRepository().insert(NO_TX, checkOf('not-a-uuid'));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgClaimCheckRepository', () => {
  const checks = new PgClaimCheckRepository();

  it('keeps the original method, result and verdict through a round trip', async () => {
    const rows = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnitFor(tx);
      await checks.insert(
        tx,
        checkOf(unit, {
          method: 'second_judge',
          result: 'contradicted',
          sha: null,
          verdictJson: { why: 'differs' },
        }),
      );
      await checks.insert(
        tx,
        checkOf(unit, {
          result: 'judge_unavailable',
          sha: null,
          method: 'judge',
          at: '2026-06-02T10:00:00.000Z',
        }),
      );
      const listed = await checks.listForUnit(tx, unit);
      const latest = await checks.latestCheck(tx, unit);
      return { listed, latest };
    });
    expect(rows.listed.ok && rows.listed.value.map((row) => [row.method, row.result])).toEqual([
      ['second_judge', 'contradicted'],
      ['judge', 'judge_unavailable'],
    ]);
    expect(rows.listed.ok && rows.listed.value[0]?.verdictJson).toEqual({ why: 'differs' });
    expect(rows.latest.ok && rows.latest.value?.result).toBe('judge_unavailable');
  });

  it('stores a verified check together with its commit', async () => {
    const latest = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnitFor(tx);
      await checks.insert(tx, checkOf(unit));
      return checks.latestCheck(tx, unit);
    });
    expect(latest.ok && latest.value?.sha).toBe(SHA);
    expect(latest.ok && latest.value?.result).toBe('verified');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgSweepRunRepository', () => {
  const sweeps = new PgSweepRunRepository();

  it('returns the watermark of the latest completed sweep of a repository', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const repo = `repo-${uuid()}`;
      const empty = await sweeps.lastWatermark(tx, repo);
      await sweeps.complete(tx, {
        id: uuid(),
        repo,
        fromSha: null,
        toSha: 'b'.repeat(40),
        hits: 2,
        reportId: uuid(),
      });
      await sweeps.complete(tx, {
        id: uuid(),
        repo,
        fromSha: 'b'.repeat(40),
        toSha: 'c'.repeat(40),
        hits: 0,
        reportId: uuid(),
      });
      const latest = await sweeps.lastWatermark(tx, repo);
      const other = await sweeps.lastWatermark(tx, `${repo}-other`);
      return { empty, latest, other };
    });
    expect(seen.empty.ok && seen.empty.value).toBeNull();
    expect(seen.latest.ok && seen.latest.value).toBe('c'.repeat(40));
    expect(seen.other.ok && seen.other.value).toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgAnchorRepository', () => {
  const anchors = new PgAnchorRepository();

  it('registers an anchor with its expectations and document and reads it back by unit and repository', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'anchors');
      const unit = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'review');
      const registered = await anchors.register(tx, {
        unitId: unit.id,
        repo: 'org/service',
        path: 'src/billing.ts',
        symbol: 'refundWindow',
        lineStart: 10,
        lineEnd: 20,
        blobSha: SHA,
        snippetHash: 'd'.repeat(64),
        watchGlobs: ['src/**/*.ts'],
        lastVerifiedSha: null,
        expectations: { symbolPresent: true, patterns: ['30 days'] },
        document: { sourceUri: 'doc://policy', quote: 'refunds within 30 days' },
      });
      await setLocalRole(tx, 'read');
      return {
        registered,
        forUnit: await anchors.listForUnit(tx, unit.id),
        indexed: await anchors.index(tx, 'org/service'),
        byPath: await anchors.anchorsForPath(tx, workspaceId, 'org/service', 'src/billing.ts'),
        elsewhere: await anchors.anchorsForPath(tx, workspaceId, 'org/service', 'src/other.ts'),
      };
    });
    expect(seen.registered.ok).toBe(true);
    const anchor = seen.forUnit.ok ? seen.forUnit.value[0] : undefined;
    expect(anchor?.expectations).toEqual({ symbolPresent: true, patterns: ['30 days'] });
    expect(anchor?.document).toEqual({
      sourceUri: 'doc://policy',
      quote: 'refunds within 30 days',
    });
    expect(anchor?.watchGlobs).toEqual(['src/**/*.ts']);
    expect(seen.indexed.ok && seen.indexed.value).toHaveLength(1);
    expect(seen.byPath.ok && seen.byPath.value).toHaveLength(1);
    expect(seen.elsewhere.ok && seen.elsewhere.value).toHaveLength(0);
  });
});

/** The owner session cannot assume the login role of the application pool, so it seeds and runs. */
async function seedUnitFor(tx: Tx): Promise<string> {
  return (await seedUnit(tx, await seedWorkspace(tx, 'claims'))).id;
}
