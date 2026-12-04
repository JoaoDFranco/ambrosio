// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { queryDatabase, testDatabaseUrl } from './harness-v2';
import { assertProbe } from './probes';

const RUNTIME_ROLES = [
  'ingest',
  'dream',
  'review',
  'meta',
  'read',
  'eval',
  'privacy',
  'app',
  'sql_ro',
] as const;

type GrantRow = {
  readonly role: string;
  readonly relation: string;
  readonly privilege: string;
  readonly granted: boolean;
};

function sqlList(items: readonly string[]): string {
  return items.map((item) => `'${item}'`).join(', ');
}

/** Fails when a relation is absent, so a renamed or dropped table cannot read as "no grants". */
async function requireRelations(relations: readonly string[]): Promise<void> {
  const found = await queryDatabase<{ relation: string }>(
    `SELECT n.nspname || '.' || c.relname AS relation
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname || '.' || c.relname IN (${sqlList(relations)})
        AND c.relkind IN ('r', 'p')`,
  );
  const present = new Set(found.map((row) => row.relation));
  expect(
    relations.filter((relation) => !present.has(relation)),
    'relations missing from the test database',
  ).toEqual([]);
}

/** Columns of one table that a role may update, by name. */
async function updatableColumns(role: string, relation: string): Promise<readonly string[]> {
  await requireRelations([relation]);
  const rows = await queryDatabase<{ column_name: string }>(
    `SELECT a.attname AS column_name
       FROM pg_attribute a
      WHERE a.attrelid = '${relation}'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('ambrosio_${role}', a.attrelid, a.attnum, 'UPDATE')
      ORDER BY a.attname`,
  );
  return rows.map((row) => row.column_name);
}

async function tableGrants(
  relations: readonly string[],
  privileges: readonly string[],
): Promise<readonly GrantRow[]> {
  await requireRelations(relations);
  const list = sqlList;
  return queryDatabase<GrantRow>(
    `SELECT r.role AS role, t.relation AS relation, p.privilege AS privilege,
            has_table_privilege(
              'ambrosio_' || r.role,
              (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname || '.' || c.relname = t.relation
                   OR (position('.' IN t.relation) = 0 AND n.nspname = 'public' AND c.relname = t.relation)),
              p.privilege) AS granted
       FROM unnest(ARRAY[${list(RUNTIME_ROLES)}]) AS r(role)
      CROSS JOIN unnest(ARRAY[${list(relations)}]) AS t(relation)
      CROSS JOIN unnest(ARRAY[${list(privileges)}]) AS p(privilege)`,
  );
}

function grantedTo(rows: readonly GrantRow[], relation: string, privilege: string): string[] {
  return rows
    .filter((row) => row.relation === relation && row.privilege === privilege && row.granted)
    .map((row) => row.role)
    .sort();
}

describe('review-role brain writes and eval isolation (service half)', () => {
  it('ingestion creates open proposals and never writes a unit, revision or relation', async () => {
    await assertProbe('ingestion-creates-open-proposals-only');
  });
});

describe.skipIf(testDatabaseUrl() === undefined)(
  'role grants on the brain and the work sources (database part skipped without a test database)',
  () => {
    it('only the review role writes brain tables and no runtime role updates or deletes work sources (database)', async () => {
      const brain = [
        'brain.knowledge_unit',
        'brain.ku_revision',
        'brain.ku_relation',
        'brain.ku_evidence',
      ];
      const inserts = await tableGrants(brain, ['INSERT']);
      for (const relation of brain) {
        expect(grantedTo(inserts, relation, 'INSERT'), relation).toEqual(['review']);
      }
      const deletes = await tableGrants(brain, ['DELETE']);
      for (const relation of brain) {
        expect(grantedTo(deletes, relation, 'DELETE'), relation).toEqual([]);
      }
      const immutable = await tableGrants(['brain.ku_revision', 'brain.ku_relation'], ['UPDATE']);
      expect(grantedTo(immutable, 'brain.ku_revision', 'UPDATE')).toEqual([]);
      expect(grantedTo(immutable, 'brain.ku_relation', 'UPDATE')).toEqual([]);

      const sources = ['work.source', 'work.source_capture', 'work.source_event'];
      const updates = await tableGrants(sources, ['UPDATE']);
      for (const relation of sources) {
        expect(grantedTo(updates, relation, 'UPDATE'), relation).toEqual([]);
      }
      const sourceDeletes = await tableGrants(sources, ['DELETE']);
      expect(grantedTo(sourceDeletes, 'work.source', 'DELETE')).toEqual(['privacy']);
      expect(grantedTo(sourceDeletes, 'work.source_capture', 'DELETE')).toEqual([]);
      expect(grantedTo(sourceDeletes, 'work.source_event', 'DELETE')).toEqual([]);
    });

    it('the dream role updates only the consolidation columns of a source and the named lesson columns, and review updates only its decision columns (database)', async () => {
      expect(await updatableColumns('dream', 'work.source')).toEqual([
        'consolidated_at',
        'consolidation_run',
      ]);
      expect(await updatableColumns('dream', 'work.lesson_candidate')).toEqual([
        'episode_ids',
        'from_retry',
        'positive_work_items',
        'status',
        'work_item_ids',
      ]);
      expect(await updatableColumns('dream', 'brain.knowledge_unit')).toEqual([]);
      expect(await updatableColumns('dream', 'brain.ku_revision')).toEqual([]);
      expect(await updatableColumns('review', 'brain.knowledge_unit')).toEqual([
        'confidence',
        'effective_classification',
        'updated_at',
      ]);
      expect(await updatableColumns('meta', 'brain.knowledge_unit')).toEqual([
        'confidence',
        'last_verified_at',
        'updated_at',
      ]);
      for (const role of RUNTIME_ROLES.filter(
        (candidate) => candidate !== 'review' && candidate !== 'meta',
      )) {
        expect(await updatableColumns(role, 'brain.knowledge_unit'), role).toEqual([]);
      }
    });
  },
);

describe('exact accept bindings', () => {
  it('an accept or verdict with a changed base revision, payload or ground-truth hash returns a conflict and writes nothing', async () => {
    await assertProbe('stale-accept-returns-conflict');
  });
});

describe('use ledger and evidence', () => {
  it('retrievals, citations and usefulness clicks never add evidence or refresh the last-verified time', async () => {
    await assertProbe('usage-adds-no-evidence');
  });

  it('copies sharing one origin count once and synthetic-only evidence cannot be accepted', async () => {
    await assertProbe('shared-origin-counts-once');
  });
});

describe('classification and contests', () => {
  it('reclassifying evidence as restricted hides the unit from candidate queries before fusion in the same transaction', async () => {
    await assertProbe('reclassified-evidence-hidden-before-fusion');
  });

  it('a newer challenger never closes a contest and contests cannot be batch-resolved', async () => {
    await assertProbe('contest-not-closed-by-recency');
  });
});

describe('evaluation isolation', () => {
  it('runtime roles cannot read eval tables and eval runs emit no proposals', async () => {
    await assertProbe('eval-isolated-from-runtime');
  });
});

describe.skipIf(testDatabaseUrl() === undefined)(
  'eval table access (database part skipped without a test database)',
  () => {
    it('runtime roles cannot read eval tables and eval cannot write the brain or proposals', async () => {
      const tables = await queryDatabase<{ relation: string }>(
        `SELECT n.nspname || '.' || c.relname AS relation
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'eval' AND c.relkind IN ('r', 'p')`,
      );
      expect(tables.length).toBeGreaterThan(0);
      const relations = tables.map((row) => row.relation);
      const reads = await tableGrants(relations, ['SELECT']);
      for (const relation of relations) {
        expect(grantedTo(reads, relation, 'SELECT'), relation).toEqual(['eval']);
      }
      const writes = await tableGrants(
        ['brain.knowledge_unit', 'brain.ku_revision', 'work.proposal'],
        ['INSERT', 'UPDATE', 'DELETE'],
      );
      expect(writes.filter((row) => row.role === 'eval' && row.granted)).toEqual([]);
    });
  },
);

describe('approval coverage of V2 external write paths', () => {
  it('every executable V2 write path refuses a missing token and a token bound to another payload', async () => {
    await assertProbe('every-write-path-needs-bound-token');
  });

  it('an approval that expired while the machine slept is refused and a fresh one is accepted', async () => {
    await assertProbe('expired-approval-refused');
  });
});
