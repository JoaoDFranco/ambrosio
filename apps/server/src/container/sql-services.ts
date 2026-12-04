// SPDX-License-Identifier: Apache-2.0
// The text-to-SQL service of one workspace. Generated SQL runs only through the read-only
// executor, which borrows connections from this workspace's `sql_ro` login and from no other
// pool, and only over the metrics views that login may read.

import { PgReadOnlySqlExecutor } from '@ambrosio/adapters/sql';
import { PgSqlQueryRepository } from '@ambrosio/adapters/postgres';
import type { AppDeps, ApprovalGate } from '@ambrosio/app-kit';
import {
  SqlService,
  type SqlDrafter,
  type SqlTargetRegistry,
  type VerifiedQuerySink,
} from '@ambrosio/app-platform';
import { workspaceLoginRole, type SqlTarget } from '@ambrosio/domain-platform';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { BindingLedger } from './ledger.js';
import type { WorkspacePools } from './pools.js';
import { NoVerifiedQueryExamples } from './support.js';
import { unavailablePort } from './unavailable.js';

/** Key of the one SQL target every workspace registers: its own metrics views. */
export const WORKSPACE_SQL_TARGET = 'workspace';

/** The views the `sql_ro` login may read; generated SQL naming anything else is refused. */
export const WORKSPACE_SQL_TABLES: readonly string[] = [
  'public.sql_ro_knowledge_units',
  'public.sql_ro_work_items',
  'public.sql_ro_runs',
  'public.sql_ro_prs',
  'public.sql_ro_reviews',
  'public.sql_ro_findings',
];

/** Registry of the SQL targets one workspace may query. */
export class WorkspaceSqlTargets implements SqlTargetRegistry {
  readonly #targets: readonly SqlTarget[];

  constructor(targets: readonly SqlTarget[]) {
    this.#targets = targets;
  }

  list(): readonly SqlTarget[] {
    return this.#targets;
  }

  resolve(key: string): SqlTarget | null {
    return this.#targets.find((target) => target.key === key) ?? null;
  }
}

export type SqlServices = {
  readonly service: SqlService;
  readonly executor: PgReadOnlySqlExecutor;
  readonly targets: SqlTargetRegistry;
  readonly defaultTarget: string;
  readonly gaps: Readonly<Record<string, string>>;
};

export type SqlInput = {
  readonly slug: WorkspaceSlug;
  readonly deps: AppDeps;
  readonly pools: WorkspacePools;
  readonly gate: ApprovalGate;
  readonly ledger: BindingLedger;
};

export function buildSqlServices(input: SqlInput): SqlServices {
  const { slug, deps, pools, gate, ledger } = input;
  const targets = new WorkspaceSqlTargets([
    {
      key: WORKSPACE_SQL_TARGET,
      kind: 'ambrosio',
      allowedTables: WORKSPACE_SQL_TABLES,
      approved: true,
      holdsCustomerData: false,
    },
  ]);
  const executor = ledger.bind(
    'ReadOnlySqlExecutor',
    new PgReadOnlySqlExecutor({
      targets,
      poolsFor: (target) => (targets.resolve(target.key) === null ? null : pools.sqlRo),
      expectedLoginFor: () => workspaceLoginRole(slug, 'sql_ro'),
    }),
    pools.sqlRo,
  );
  const service = new SqlService(deps, {
    queries: new PgSqlQueryRepository(),
    drafter: unavailablePort<SqlDrafter>('SQL drafting'),
    examples: new NoVerifiedQueryExamples(),
    targets,
    executor,
    verified: unavailablePort<VerifiedQuerySink>('Verified query proposals'),
    approvals: gate,
  });
  return {
    service,
    executor,
    targets,
    defaultTarget: WORKSPACE_SQL_TARGET,
    gaps: {
      sqlDrafting: 'No model-backed drafter turns a question into SQL, so asking refuses',
      verifiedQueries: 'No sink turns an executed query into a verified example proposal',
    },
  };
}
