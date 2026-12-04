// SPDX-License-Identifier: Apache-2.0
// Text-to-SQL persistence and execution ports consumed by SqlService.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { SqlTarget, SqlValidation } from '@ambrosio/domain-platform';
import type { Iso8601 } from '@ambrosio/kernel';

export interface StoredSqlQuery {
  readonly id: string;
  readonly question: string;
  readonly sql: string;
  readonly dialect: 'postgresql';
  readonly target: string;
  readonly validation: SqlValidation;
  readonly executed: boolean;
  readonly executedAt: Iso8601 | null;
  readonly rowCount: number | null;
  readonly approvalId: string | null;
  readonly verifiedUnitId: string | null;
}

export interface SqlQueryRepository {
  insert(tx: Tx, row: StoredSqlQuery): Promise<void>;
  findById(tx: Tx, id: string): Promise<StoredSqlQuery | null>;
  update(tx: Tx, row: StoredSqlQuery): Promise<void>;
}

export interface VerifiedQueryExample {
  readonly question: string;
  readonly sql: string;
  readonly target: string;
}

export interface VerifiedQueryLookup {
  similar(
    ctx: UseCaseContext,
    input: {
      readonly question: string;
      readonly target: string;
    },
  ): Promise<readonly VerifiedQueryExample[]>;
}

export interface SqlDrafter {
  draft(
    ctx: UseCaseContext,
    input: {
      readonly question: string;
      readonly target: SqlTarget;
      readonly examples: readonly VerifiedQueryExample[];
    },
  ): Promise<Result<string>>;
}

export interface SqlTargetRegistry {
  list(): readonly SqlTarget[];
  resolve(key: string): SqlTarget | null;
}

export interface SqlExplainPlan {
  readonly ok: true;
}

export interface SqlRunResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
}

export interface ReadOnlySqlExecutor {
  explain(target: SqlTarget, sql: string): Promise<Result<SqlExplainPlan>>;
  run(
    target: SqlTarget,
    sql: string,
    options: { readonly maxRows: number },
  ): Promise<Result<SqlRunResult>>;
}

export interface VerifiedQueryProposal {
  readonly question: string;
  readonly sql: string;
  readonly target: string;
}

export interface VerifiedQuerySink {
  propose(input: VerifiedQueryProposal): Promise<Result<{ readonly id: string }>>;
}
