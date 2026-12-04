// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  AllowAllApprovalGate,
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ok, type Result } from '@ambrosio/kernel';
import { validateGeneratedSql, type SqlTarget } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import { SqlService } from './sql';
import type {
  SqlDrafter,
  SqlTargetRegistry,
  VerifiedQueryLookup,
  VerifiedQueryProposal,
  VerifiedQuerySink,
} from './ports/sql';
import { FakeSqlExecutor, InMemorySqlQueryRepository } from './testing/outbox-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'jane.doe', workspaceId: WORKSPACE, requestId: REQUEST };

const VALID_SQL = 'SELECT id FROM public.metrics LIMIT 10';

function ambrosioTarget(overrides: Partial<SqlTarget> = {}): SqlTarget {
  return {
    key: 'ambrosio_dev',
    kind: 'non_production',
    allowedTables: ['public.metrics', 'public.runs'],
    maxRows: 100,
    approved: true,
    holdsCustomerData: false,
    ...overrides,
  };
}

function buildDeps(toggles: StaticToggles): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

function sequentialIds(): AppDeps['ids'] {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

class StaticTargets implements SqlTargetRegistry {
  private readonly targets: readonly SqlTarget[];

  constructor(targets: readonly SqlTarget[]) {
    this.targets = targets;
  }

  list(): readonly SqlTarget[] {
    return this.targets;
  }

  resolve(key: string): SqlTarget | null {
    return this.targets.find((entry) => entry.key === key) ?? null;
  }
}

class FixedDrafter implements SqlDrafter {
  private readonly sql: string;

  constructor(sql: string) {
    this.sql = sql;
  }

  draft(): Promise<Result<string>> {
    return Promise.resolve(ok(this.sql));
  }
}

class EmptyExamples implements VerifiedQueryLookup {
  similar(): Promise<[]> {
    return Promise.resolve([]);
  }
}

class RecordingVerifiedSink implements VerifiedQuerySink {
  readonly proposals: { question: string; sql: string; target: string }[] = [];

  propose(input: VerifiedQueryProposal): Promise<Result<{ readonly id: string }>> {
    this.proposals.push(input);
    return Promise.resolve(ok({ id: '11111111-1111-4111-8111-111111111111' }));
  }
}

function buildService(
  deps: AppDeps,
  targets: SqlTargetRegistry,
  executor: FakeSqlExecutor,
  drafter: SqlDrafter,
  verified: VerifiedQuerySink,
  gate?: AllowAllApprovalGate,
) {
  const approvals = gate ?? new AllowAllApprovalGate(deps.clock);
  return {
    service: new SqlService(deps, {
      queries: new InMemorySqlQueryRepository(),
      drafter,
      examples: new EmptyExamples(),
      targets,
      executor,
      verified,
      approvals,
    }),
    gate: approvals,
  };
}

describe('SqlService execute toggle and targets', () => {
  it('returns toggle_off when sql.execute is off and never calls the executor', async () => {
    const deps = buildDeps(new StaticToggles());
    const executor = new FakeSqlExecutor();
    const { service } = buildService(
      deps,
      new StaticTargets([ambrosioTarget()]),
      executor,
      new FixedDrafter(VALID_SQL),
      new RecordingVerifiedSink(),
    );
    const asked = await service.ask(ctx, { question: 'how many?', target: 'ambrosio_dev' });
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      return;
    }
    const executed = await service.execute(ctx, asked.value.id, 'appr-1');
    expect(executed.ok).toBe(false);
    if (executed.ok) {
      return;
    }
    expect(executed.error.code).toBe('toggle_off');
    expect(executor.runCalls).toHaveLength(0);
    expect(executor.explainCalls).toHaveLength(0);
  });

  it('returns forbidden for targets outside the registry or with disallowed kinds', async () => {
    const deps = buildDeps(new StaticToggles({ 'sql.execute': 'on' }));
    const executor = new FakeSqlExecutor();
    const { service } = buildService(
      deps,
      new StaticTargets([
        ambrosioTarget({ key: 'prod', kind: 'aggregated', approved: true }),
        ambrosioTarget({ key: 'customer', holdsCustomerData: true }),
      ]),
      executor,
      new FixedDrafter(VALID_SQL),
      new RecordingVerifiedSink(),
    );
    const missing = await service.ask(ctx, { question: 'q', target: 'missing' });
    expect(missing.ok).toBe(false);

    const aggregated = await service.ask(ctx, { question: 'q', target: 'prod' });
    expect(aggregated.ok).toBe(true);
    if (!aggregated.ok) {
      return;
    }
    const blockedAgg = await service.execute(ctx, aggregated.value.id, 'appr-1');
    expect(blockedAgg.ok).toBe(false);
    if (blockedAgg.ok) {
      return;
    }
    expect(blockedAgg.error.code).toBe('forbidden');

    const customerTarget = ambrosioTarget({ key: 'customer', holdsCustomerData: true });
    const validatedCustomer = validateGeneratedSql(VALID_SQL, ambrosioTarget());
    expect(validatedCustomer.ok).toBe(true);
    if (!validatedCustomer.ok) {
      return;
    }
    const customerRow = {
      id: '00000000-0000-4000-8000-000000000099',
      question: 'q2',
      sql: VALID_SQL,
      dialect: 'postgresql' as const,
      target: customerTarget.key,
      validation: validatedCustomer.value,
      executed: false,
      executedAt: null,
      rowCount: null,
      approvalId: null,
      verifiedUnitId: null,
    };
    const customerRepo = new InMemorySqlQueryRepository();
    await deps.uow.run(async (tx) => {
      await customerRepo.insert(tx, customerRow);
    });
    const customerService = new SqlService(deps, {
      queries: customerRepo,
      drafter: new FixedDrafter(VALID_SQL),
      examples: new EmptyExamples(),
      targets: new StaticTargets([
        ambrosioTarget({ key: 'prod', kind: 'aggregated', approved: true }),
        customerTarget,
      ]),
      executor,
      verified: new RecordingVerifiedSink(),
      approvals: new AllowAllApprovalGate(deps.clock),
    });
    const blockedCustomer = await customerService.execute(ctx, customerRow.id, 'appr-2');
    expect(blockedCustomer.ok).toBe(false);
    if (blockedCustomer.ok) {
      return;
    }
    expect(blockedCustomer.error.code).toBe('forbidden');
  });

  it('rejects tampered stored SQL during execute re-validation', async () => {
    const deps = buildDeps(new StaticToggles({ 'sql.execute': 'on' }));
    const repo = new InMemorySqlQueryRepository();
    const executor = new FakeSqlExecutor();
    const target = ambrosioTarget();
    const validated = validateGeneratedSql(VALID_SQL, target);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const row = {
      id: '00000000-0000-4000-8000-000000000001',
      question: 'q',
      sql: 'SELECT id FROM public.secrets LIMIT 1',
      dialect: 'postgresql' as const,
      target: target.key,
      validation: validated.value,
      executed: false,
      executedAt: null,
      rowCount: null,
      approvalId: null,
      verifiedUnitId: null,
    };
    await deps.uow.run(async (tx) => {
      await repo.insert(tx, row);
    });
    const service = new SqlService(deps, {
      queries: repo,
      drafter: new FixedDrafter(VALID_SQL),
      examples: new EmptyExamples(),
      targets: new StaticTargets([target]),
      executor,
      verified: new RecordingVerifiedSink(),
      approvals: new AllowAllApprovalGate(deps.clock),
    });
    const executed = await service.execute(ctx, row.id, 'appr-1');
    expect(executed.ok).toBe(false);
    expect(executor.runCalls).toHaveLength(0);
  });
});

describe('SqlService execute approval and executor', () => {
  it('consumes sql.execute approval, runs explain then run with maxRows, and records row_count', async () => {
    const deps = buildDeps(new StaticToggles({ 'sql.execute': 'on' }));
    const executor = new FakeSqlExecutor();
    const target = ambrosioTarget();
    const gate = new AllowAllApprovalGate(deps.clock);
    const { service } = buildService(
      deps,
      new StaticTargets([target]),
      executor,
      new FixedDrafter(VALID_SQL),
      new RecordingVerifiedSink(),
      gate,
    );
    const asked = await service.ask(ctx, { question: 'count runs', target: target.key });
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      return;
    }
    const executed = await service.execute(ctx, asked.value.id, 'appr-execute');
    expect(executed.ok).toBe(true);
    if (!executed.ok) {
      return;
    }
    expect(executor.explainCalls).toHaveLength(1);
    expect(executor.runCalls).toHaveLength(1);
    expect(executor.runCalls[0]?.maxRows).toBe(asked.value.validation.limit);
    expect(executed.value.query.rowCount).toBe(1);
    expect(executed.value.query.approvalId).toBe('appr-execute');
    const validation = validateGeneratedSql(VALID_SQL, target);
    expect(validation.ok).toBe(true);
    if (!validation.ok) {
      return;
    }
    expect(gate.consumed[0]?.action).toBe('sql.execute');
    expect(gate.consumed[0]?.payload).toEqual({
      sqlHash: validation.value.sqlHash,
      target: target.key,
    });
    expect(executor.explainCalls[0]?.sql).toBe(VALID_SQL);
    expect(executor.runCalls[0]?.sql).toBe(VALID_SQL);
  });
});

describe('SqlService verify', () => {
  it('creates a query-example proposal and rejects automation actors', async () => {
    const deps = buildDeps(new StaticToggles({ 'sql.execute': 'on' }));
    const executor = new FakeSqlExecutor();
    const verified = new RecordingVerifiedSink();
    const target = ambrosioTarget();
    const { service } = buildService(
      deps,
      new StaticTargets([target]),
      executor,
      new FixedDrafter(VALID_SQL),
      verified,
    );
    const asked = await service.ask(ctx, { question: 'runs today', target: target.key });
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      return;
    }
    await service.execute(ctx, asked.value.id, 'appr-execute');
    const agentAttempt = await service.verify({ ...ctx, actor: 'run:worker' }, asked.value.id);
    expect(agentAttempt.ok).toBe(false);
    if (agentAttempt.ok) {
      return;
    }
    expect(agentAttempt.error.code).toBe('forbidden');

    const verifiedRow = await service.verify(ctx, asked.value.id);
    expect(verifiedRow.ok).toBe(true);
    if (!verifiedRow.ok) {
      return;
    }
    expect(verified.proposals).toHaveLength(1);
    expect(verifiedRow.value.verifiedUnitId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('returns precondition_failed when the query was not executed', async () => {
    const deps = buildDeps(new StaticToggles());
    const { service } = buildService(
      deps,
      new StaticTargets([ambrosioTarget()]),
      new FakeSqlExecutor(),
      new FixedDrafter(VALID_SQL),
      new RecordingVerifiedSink(),
    );
    const asked = await service.ask(ctx, { question: 'draft only', target: 'ambrosio_dev' });
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      return;
    }
    const result = await service.verify(ctx, asked.value.id);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
  });
});
