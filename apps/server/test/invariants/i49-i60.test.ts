// SPDX-License-Identifier: Apache-2.0
import { rolledBackAs, txOf } from '@ambrosio/adapters/postgres';
import { describe, expect, it } from 'vitest';

import { queryDatabase, rawStatement as rawCount, testDatabaseUrl } from './harness-v2';
import { assertProbe } from './probes';

describe('notification discipline', () => {
  it('a third priority-one banner in a day is suppressed, dismissals back off and focus mode batches', async () => {
    await assertProbe('notification-discipline-holds');
  });
});

describe('self-improvement exports', () => {
  it('self-improvement never writes dotfiles and shell exports stage behind approval and the seven-day breaker', async () => {
    await assertProbe('self-improvement-stages-shell-exports');
  });
});

describe('verification cockpit and sensors', () => {
  it('a ground-truth change between render and verdict returns a conflict and a noisy sensor is not activated', async () => {
    await assertProbe('cockpit-conflict-and-noisy-sensor-inactive');
  });
});

describe('collaborative projects', () => {
  it('collaborative access is deny-first and brought agents get the intersected access with one turn per mention', async () => {
    await assertProbe('collab-access-deny-first');
  });
});

describe.skipIf(testDatabaseUrl() === undefined)(
  'collaborative row-level security (database part skipped without a test database)',
  () => {
    const COLLAB_TABLES = [
      'collab.project_member',
      'collab.acl_rule',
      'collab.intent_lease',
      'collab.audit_ledger',
    ];

    it('every collab table forces row-level security, the audit ledger is append-only and the application role cannot bypass it (database)', async () => {
      const security = await queryDatabase<{
        relation: string;
        enabled: boolean;
        forced: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS relation,
                c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'collab' AND c.relkind IN ('r', 'p')
          ORDER BY 1`,
      );
      expect(security.map((row) => row.relation)).toEqual([...COLLAB_TABLES].sort());
      for (const row of security) {
        expect(row.enabled, `${row.relation} enables row-level security`).toBe(true);
        expect(row.forced, `${row.relation} forces row-level security`).toBe(true);
      }

      const ledgerPolicies = await queryDatabase<{ cmd: string }>(
        `SELECT p.polcmd AS cmd FROM pg_policy p
           JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'collab' AND c.relname = 'audit_ledger'`,
      );
      expect(ledgerPolicies.map((row) => row.cmd).sort()).toEqual(['a', 'r']);

      const app = await queryDatabase<{ bypass: boolean; super: boolean }>(
        `SELECT rolbypassrls AS bypass, rolsuper AS super FROM pg_roles WHERE rolname = 'ambrosio_app'`,
      );
      expect(app).toEqual([{ bypass: false, super: false }]);

      const others = await queryDatabase<{ role: string; relation: string }>(
        `SELECT r.rolname AS role, t.relation AS relation
           FROM pg_roles r CROSS JOIN unnest(ARRAY[${COLLAB_TABLES.map((table) => `'${table}'`).join(', ')}]) AS t(relation)
          WHERE r.rolname LIKE 'ambrosio\\_%'
            AND r.rolname NOT IN ('ambrosio_app', 'ambrosio_owner', 'ambrosio_bootstrap')
            AND has_table_privilege(r.rolname, t.relation, 'SELECT')`,
      );
      expect(others).toEqual([]);
    });

    it('without an acting user the application role sees no collab row (database)', async () => {
      const counts = await rolledBackAs('app', async (tx) => {
        const read = async (table: string): Promise<number> => {
          const result = await txOf(tx).executeQuery(
            rawCount(`SELECT count(*)::int AS total FROM ${table}`),
          );
          return Number((result.rows[0] as { total: number }).total);
        };
        return Promise.all(COLLAB_TABLES.map(read));
      });
      expect(counts).toEqual([0, 0, 0, 0]);
    });
  },
);

describe('local models and claim closure', () => {
  it('non-loopback local endpoints are refused and claim closure needs 97 of 100 owner-label precision', async () => {
    await assertProbe('local-endpoints-loopback-only');
  });
});

describe('decision graph and contests', () => {
  it('a causal edge that would create a cycle is refused and an unexplained partial overlap opens a contest', async () => {
    await assertProbe('causal-cycle-refused-and-overlap-contested');
  });
});

describe('source withdrawal', () => {
  it('withdrawing a source retracts the units left without an independent origin, flags the ones that keep one and leaves the rest alone', async () => {
    await assertProbe('withdrawal-retracts-transitively');
  });

  it('a recheck proposal that fails its checks rolls the whole retraction back', async () => {
    await assertProbe('failed-recheck-rolls-back-retraction');
  });
});

describe('signal consumers', () => {
  it('signal consumers fence payloads as data, honour focus budgets and never write without a confirmed workflow', async () => {
    await assertProbe('signals-fenced-as-data');
  });
});

describe('ingestion queues and index upgrades', () => {
  it('a failing item advances no offset, moves to the dead-letter queue after three failures, and an index upgrade swaps only after its shadow eval passes', async () => {
    await assertProbe('failing-item-dead-lettered-after-three');
  });
});

describe('project routing envelope', () => {
  it('project work reads only mounted brains and writes only to personal and bound team outboxes', async () => {
    await assertProbe('project-routing-stays-in-envelope');
  });
});

describe('admission firewall', () => {
  it('sidecar data, ephemeral turns and personal-life queries never pass admission', async () => {
    await assertProbe('admission-firewall-holds');
  });
});

describe('transfer books', () => {
  it('a transfer book is citation-pinned, respects both ceilings and the gate, keeps origin lineage and binds the target changeset to its hash', async () => {
    await assertProbe('transfer-book-citation-pinned');
  });
});
