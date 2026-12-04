// SPDX-License-Identifier: Apache-2.0
// Text-to-SQL drafts, guarded execution, and verified query proposals.

import type { AppDeps, ApprovalGate, UseCaseContext } from '@ambrosio/app-kit';
import { appError, toIso, type Result, err, ok } from '@ambrosio/kernel';
import { validateGeneratedSql, type SqlTarget } from '@ambrosio/domain-platform';

import type {
  ReadOnlySqlExecutor,
  SqlDrafter,
  SqlQueryRepository,
  SqlTargetRegistry,
  StoredSqlQuery,
  VerifiedQueryLookup,
  VerifiedQuerySink,
} from './ports/sql';

export interface SqlAskInput {
  readonly question: string;
  readonly target: string;
}

function isAutomationActor(actor: string): boolean {
  const trimmed = actor.trim().toLowerCase();
  if (trimmed === 'agent' || trimmed === 'run') {
    return true;
  }
  return trimmed.startsWith('agent:') || trimmed.startsWith('run:') || trimmed.startsWith('job:');
}

function executionAllowedTarget(target: SqlTarget | null): target is SqlTarget {
  if (target === null) {
    return false;
  }
  if (target.kind !== 'ambrosio' && target.kind !== 'non_production') {
    return false;
  }
  if (target.holdsCustomerData) {
    return false;
  }
  if (target.kind === 'non_production' && !target.approved) {
    return false;
  }
  return true;
}

interface SqlServicePorts {
  readonly queries: SqlQueryRepository;
  readonly drafter: SqlDrafter;
  readonly examples: VerifiedQueryLookup;
  readonly targets: SqlTargetRegistry;
  readonly executor: ReadOnlySqlExecutor;
  readonly verified: VerifiedQuerySink;
  readonly approvals: ApprovalGate;
}

export class SqlService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly toggles: AppDeps['toggles'];
  private readonly queries: SqlQueryRepository;
  private readonly drafter: SqlDrafter;
  private readonly examples: VerifiedQueryLookup;
  private readonly targets: SqlTargetRegistry;
  private readonly executor: ReadOnlySqlExecutor;
  private readonly verified: VerifiedQuerySink;
  private readonly approvals: ApprovalGate;

  constructor(deps: AppDeps, ports: SqlServicePorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.toggles = deps.toggles;
    this.queries = ports.queries;
    this.drafter = ports.drafter;
    this.examples = ports.examples;
    this.targets = ports.targets;
    this.executor = ports.executor;
    this.verified = ports.verified;
    this.approvals = ports.approvals;
  }

  async ask(ctx: UseCaseContext, input: SqlAskInput): Promise<Result<StoredSqlQuery>> {
    const targetKey = input.target;
    const target = this.targets.resolve(targetKey);
    if (target === null) {
      return err(appError('validation_failed', 'SQL target is not registered'));
    }
    const examples = await this.examples.similar(ctx, {
      question: input.question,
      target: targetKey,
    });
    const drafted = await this.drafter.draft(ctx, {
      question: input.question,
      target,
      examples,
    });
    if (!drafted.ok) {
      return drafted;
    }
    const validated = validateGeneratedSql(drafted.value, target);
    if (!validated.ok) {
      return validated;
    }
    const row: StoredSqlQuery = {
      id: this.ids.next(),
      question: input.question,
      sql: drafted.value,
      dialect: 'postgresql',
      target: targetKey,
      validation: validated.value,
      executed: false,
      executedAt: null,
      rowCount: null,
      approvalId: null,
      verifiedUnitId: null,
    };
    await this.uow.run(async (tx) => {
      await this.queries.insert(tx, row);
    });
    return ok(row);
  }

  async get(ctx: UseCaseContext, id: string): Promise<Result<StoredSqlQuery>> {
    void ctx;
    return this.uow.read(async (tx) => {
      const row = await this.queries.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'sql query not found'));
      }
      return ok(row);
    });
  }

  async execute(
    ctx: UseCaseContext,
    id: string,
    approvalId: string,
  ): Promise<Result<{ readonly query: StoredSqlQuery; readonly result: SqlRunPayload }>> {
    if (!this.toggles.isOn('sql.execute')) {
      return err(appError('toggle_off', 'sql.execute is disabled'));
    }
    return this.uow.run(async (tx) => {
      const row = await this.queries.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'sql query not found'));
      }
      if (row.executed) {
        return err(appError('conflict', 'sql query was already executed'));
      }
      const target = this.targets.resolve(row.target);
      if (!executionAllowedTarget(target)) {
        return err(appError('forbidden', 'sql target is not permitted for execution'));
      }
      const validated = validateGeneratedSql(row.sql, target);
      if (!validated.ok) {
        return validated;
      }
      const payload = { sqlHash: validated.value.sqlHash, target: row.target };
      const receipt = await this.approvals.consume(tx, {
        approvalId,
        action: 'sql.execute',
        payload,
      });
      if (!receipt.ok) {
        return receipt;
      }
      const explained = await this.executor.explain(target, row.sql);
      if (!explained.ok) {
        return explained;
      }
      const run = await this.executor.run(target, row.sql, { maxRows: validated.value.limit });
      if (!run.ok) {
        return run;
      }
      const executedAt = toIso(this.clock.now());
      const updated: StoredSqlQuery = {
        ...row,
        validation: validated.value,
        executed: true,
        executedAt,
        rowCount: run.value.rowCount,
        approvalId: receipt.value.approvalId,
      };
      await this.queries.update(tx, updated);
      return ok({ query: updated, result: run.value });
    });
  }

  async verify(ctx: UseCaseContext, id: string): Promise<Result<StoredSqlQuery>> {
    if (isAutomationActor(ctx.actor)) {
      return err(appError('forbidden', 'only a human actor can verify a sql query'));
    }
    return this.uow.run(async (tx) => {
      const row = await this.queries.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'sql query not found'));
      }
      if (!row.executed) {
        return err(appError('precondition_failed', 'only executed queries can be verified'));
      }
      const proposed = await this.verified.propose({
        question: row.question,
        sql: row.sql,
        target: row.target,
      });
      if (!proposed.ok) {
        return proposed;
      }
      const updated: StoredSqlQuery = {
        ...row,
        verifiedUnitId: proposed.value.id,
      };
      await this.queries.update(tx, updated);
      return ok(updated);
    });
  }
}

export interface SqlRunPayload {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
}

export type {
  ReadOnlySqlExecutor,
  SqlDrafter,
  SqlQueryRepository,
  SqlTargetRegistry,
  StoredSqlQuery,
  VerifiedQueryLookup,
  VerifiedQuerySink,
};
