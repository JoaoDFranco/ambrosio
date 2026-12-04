// SPDX-License-Identifier: Apache-2.0
// Deterministic in-memory outbox and SQL fakes for tests.

import type { ApprovalReceipt, Tx } from '@ambrosio/app-kit';
import type { Result, Iso8601 } from '@ambrosio/kernel';
import {
  countTowardDailyLimit,
  type DestinationSharedStatus,
  type OutboxDestination,
} from '@ambrosio/domain-platform';
import { ok } from '@ambrosio/kernel';

import type {
  OutboxListFilter,
  OutboxRepository,
  SlackPostOutcome,
  SlackPostPayload,
  SlackPoster,
  StoredOutboxMessage,
} from '../ports/outbox';
import type {
  ReadOnlySqlExecutor,
  SqlExplainPlan,
  SqlQueryRepository,
  SqlRunResult,
  StoredSqlQuery,
} from '../ports/sql';
import type { SqlTarget } from '@ambrosio/domain-platform';

export class InMemoryOutboxRepository implements OutboxRepository {
  private readonly rows = new Map<string, StoredOutboxMessage>();

  insert(tx: Tx, message: StoredOutboxMessage): Promise<void> {
    void tx;
    this.rows.set(message.id, message);
    return Promise.resolve();
  }

  update(tx: Tx, message: StoredOutboxMessage): Promise<void> {
    void tx;
    this.rows.set(message.id, message);
    return Promise.resolve();
  }

  findById(tx: Tx, id: string): Promise<StoredOutboxMessage | null> {
    void tx;
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  list(tx: Tx, filter: OutboxListFilter): Promise<readonly StoredOutboxMessage[]> {
    void tx;
    let values = [...this.rows.values()];
    if (filter.status !== undefined) {
      values = values.filter((row) => row.status === filter.status);
    }
    if (filter.limit !== undefined) {
      values = values.slice(0, filter.limit);
    }
    return Promise.resolve(values);
  }

  countPostedSince(tx: Tx, since: Date): Promise<number> {
    void tx;
    const end = new Date(since.getTime() + 86_400_000);
    return Promise.resolve(
      countTowardDailyLimit(
        [...this.rows.values()].map((row) => ({
          id: row.id,
          destination: row.destination,
          text: row.text,
          blocks: row.blocks,
          source: row.source,
          scan: row.scan,
          payloadHash: row.payloadHash,
          status: row.status,
          deliveryPath: row.deliveryPath,
          permalink: row.permalink,
          postedAt: row.postedAt,
          sendStartedAt: row.sendStartedAt,
          idempotencyKey: row.idempotencyKey,
          approvalId: row.approvalId,
        })),
        since,
        end,
      ),
    );
  }
}

export class FakeSlackPoster implements SlackPoster {
  readonly calls: { payload: SlackPostPayload; idempotencyKey: string }[] = [];
  private outcome: SlackPostOutcome = {
    kind: 'confirmed',
    ts: '123.456',
    permalink: 'https://slack.example/archives/C/123.456',
  };

  setOutcome(outcome: SlackPostOutcome): void {
    this.outcome = outcome;
  }

  post(payload: SlackPostPayload, idempotencyKey: string): Promise<SlackPostOutcome> {
    this.calls.push({ payload, idempotencyKey });
    return Promise.resolve(this.outcome);
  }
}

export class InMemorySqlQueryRepository implements SqlQueryRepository {
  private readonly rows = new Map<string, StoredSqlQuery>();

  insert(tx: Tx, row: StoredSqlQuery): Promise<void> {
    void tx;
    this.rows.set(row.id, row);
    return Promise.resolve();
  }

  findById(tx: Tx, id: string): Promise<StoredSqlQuery | null> {
    void tx;
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  update(tx: Tx, row: StoredSqlQuery): Promise<void> {
    void tx;
    this.rows.set(row.id, row);
    return Promise.resolve();
  }
}

export class FakeSqlExecutor implements ReadOnlySqlExecutor {
  readonly explainCalls: { target: SqlTarget; sql: string }[] = [];
  readonly runCalls: { target: SqlTarget; sql: string; maxRows: number }[] = [];
  private runResult: Result<SqlRunResult> = ok({
    columns: ['id'],
    rows: [[1]],
    rowCount: 1,
    truncated: false,
  });

  setRunResult(result: Result<SqlRunResult>): void {
    this.runResult = result;
  }

  explain(target: SqlTarget, sql: string): Promise<Result<SqlExplainPlan>> {
    this.explainCalls.push({ target, sql });
    return Promise.resolve(ok({ ok: true }));
  }

  run(
    target: SqlTarget,
    sql: string,
    options: { readonly maxRows: number },
  ): Promise<Result<SqlRunResult>> {
    this.runCalls.push({ target, sql, maxRows: options.maxRows });
    return Promise.resolve(this.runResult);
  }
}

export function fixedSharedStatus(status: DestinationSharedStatus) {
  return (_destination: OutboxDestination): DestinationSharedStatus => {
    void _destination;
    return status;
  };
}

export function storedReceipt(
  approvalId: string,
  payloadHash: string,
  consumedAt: Iso8601,
): ApprovalReceipt {
  return { approvalId, payloadHash, consumedAt };
}
