// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Tx } from '@ambrosio/app-kit';
import type { GraphLintFinding } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { PgBrainGraphLintRepository } from './brain-graph-lint-repo.js';
import {
  seedEvidence,
  seedRelation,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;

function kindsOf(
  result: Awaited<ReturnType<PgBrainGraphLintRepository['lint']>>,
  unitId: string,
): string[] {
  return result.ok
    ? result.value
        .filter((finding: GraphLintFinding) => finding.unitId === unitId)
        .map((finding) => finding.kind)
    : ['lint failed'];
}

describe('PgBrainGraphLintRepository', () => {
  it('contains no statement that writes', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./brain-graph-lint-repo.ts', import.meta.url)),
      'utf8',
    );
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT)\b/i);
  });

  it('refuses a workspace id that is not a UUID', async () => {
    const result = await new PgBrainGraphLintRepository().lint(NO_TX, 'nope');
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgBrainGraphLintRepository checks', () => {
  const lint = new PgBrainGraphLintRepository();

  async function supported(
    tx: Tx,
    workspaceId: string,
    options: { key?: string; authorityClass?: string } = {},
  ): Promise<string> {
    const unit = await seedUnit(
      tx,
      workspaceId,
      options.key === undefined ? {} : { key: options.key },
    );
    const revisionId = await seedRevision(tx, unit.id, 1, { origin: 'machine' });
    const source = await seedSource(tx, workspaceId, 'internal', {
      authorityClass: options.authorityClass ?? 'code',
    });
    await seedEvidence(tx, revisionId, source.id);
    return unit.id;
  }

  it('reports nothing for connected units whose evidence is live and not synthetic', async () => {
    const findings = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const one = await supported(tx, workspaceId);
      const two = await supported(tx, workspaceId);
      await seedRelation(tx, { from: one, to: two });
      await setLocalRole(tx, 'read');
      return lint.lint(tx, workspaceId);
    });
    expect(findings.ok && findings.value).toEqual([]);
  });

  it('flags a relation that points at a deprecated unit with no successor', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const live = await supported(tx, workspaceId);
      const retired = await seedUnit(tx, workspaceId);
      await seedRevision(tx, retired.id, 1, { unitStatus: 'deprecated' });
      await seedRelation(tx, { from: live, to: retired.id, relation: 'depends_on' });
      await setLocalRole(tx, 'read');
      return { live, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.live)).toEqual(['relation_to_deprecated_without_successor']);
  });

  it('flags an accepted unit that has no relation to another unit', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const alone = await supported(tx, workspaceId);
      await setLocalRole(tx, 'read');
      return { alone, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.alone)).toEqual(['orphan_accepted_unit']);
  });

  it('flags a machine-authored revision whose evidence is all withdrawn', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const unitId = await supported(tx, workspaceId);
      const partner = await supported(tx, workspaceId);
      await seedRelation(tx, { from: unitId, to: partner });
      await sql`
        UPDATE brain.ku_evidence SET withdrawn_at = now()
        WHERE revision_id IN (SELECT id FROM brain.ku_revision WHERE unit_id = ${unitId}::uuid)
      `.execute(txOf(tx));
      await setLocalRole(tx, 'read');
      return { unitId, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.unitId)).toEqual(['evidence_only_withdrawn']);
  });

  it('flags a unit whose live evidence comes only from synthetic sources', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const unitId = await supported(tx, workspaceId, { authorityClass: 'synthetic' });
      const partner = await supported(tx, workspaceId);
      await seedRelation(tx, { from: unitId, to: partner });
      await setLocalRole(tx, 'read');
      return { unitId, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.unitId)).toEqual(['evidence_only_synthetic']);
  });

  it('flags a unit whose current revision has a blank statement', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const unit = await seedUnit(tx, workspaceId);
      await seedRevision(tx, unit.id, 1, { statement: '   ' });
      const partner = await supported(tx, workspaceId);
      await seedRelation(tx, { from: unit.id, to: partner });
      await setLocalRole(tx, 'read');
      return { unitId: unit.id, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.unitId)).toEqual(['missing_v2_field']);
  });

  it('flags keys that differ only in letter case', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'lint');
      const upper = await supported(tx, workspaceId, { key: 'Billing/Refund-Window' });
      const lower = await supported(tx, workspaceId, { key: 'billing/refund-window' });
      await seedRelation(tx, { from: upper, to: lower });
      await setLocalRole(tx, 'read');
      return { upper, lower, result: await lint.lint(tx, workspaceId) };
    });
    expect(kindsOf(seen.result, seen.upper)).toEqual(['duplicate_key']);
    expect(kindsOf(seen.result, seen.lower)).toEqual(['duplicate_key']);
  });

  it('ignores the units of another workspace', async () => {
    const findings = await rolledBackAs('owner', async (tx) => {
      const mine = await seedWorkspace(tx, 'lint');
      const theirs = await seedWorkspace(tx, 'lint');
      await supported(tx, theirs);
      await setLocalRole(tx, 'read');
      return lint.lint(tx, mine);
    });
    expect(findings.ok && findings.value).toEqual([]);
  });
});
