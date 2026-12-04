// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { AgentRequestRow, IntakeRunRow, StoredPlan, WorkItem } from '@ambrosio/app-work';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import { PgIntakeRepository } from './work-intake.js';
import { PgWorkItemRepository } from './work-items.js';
import { PgAgentRequestRepository, PgPlanRepository } from './work-plans.js';

const configured = process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined;
const DOSSIER_HASH = `sha256:${'d'.repeat(64)}`;
const PLAN_HASH = `sha256:${'e'.repeat(64)}`;

type Fixture = { readonly item: WorkItem; readonly run: IntakeRunRow };

async function seed(tx: Tx, dossierHash: string | null = DOSSIER_HASH): Promise<Fixture> {
  const itemId = randomUUID();
  const item: WorkItem = {
    id: itemId,
    workspaceId: randomUUID(),
    source: 'ticket',
    origin: 'imported',
    importedVia: 'key',
    ticketProvider: 'tracker',
    externalKey: `KEY-${itemId.slice(0, 8)}`,
    title: 'Refund flow',
    status: 'intake',
    intakeSubstate: 'gathering',
    intakeReturnedFromWaiting: false,
    repo: 'payments',
    priority: null,
    readiness: null,
    profileKey: null,
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
  };
  await new PgWorkItemRepository().save(tx, item);
  const run: IntakeRunRow = {
    id: randomUUID(),
    workspaceId: item.workspaceId,
    workItemId: item.id,
    projectId: 'project-1',
    origin: 'studio',
    depth: 'standard',
    depthReasons: [],
    budget: { depth: 'standard', minutes: 30, researchers: 2, spentMinutes: 0 },
    snapshotId: randomUUID(),
    snapshotHash: PLAN_HASH,
    brainWatermark: 1,
    repoShas: {},
    status: dossierHash === null ? 'gathering' : 'confirmed',
    round: 1,
    suggestion: null,
    deferredQuestions: 0,
    inputs: {
      ticketSnapshotHash: PLAN_HASH,
      commentsHash: PLAN_HASH,
      answersHash: PLAN_HASH,
      sourcesHash: PLAN_HASH,
      brainWatermark: 1,
      repositoryShas: {},
    },
    dossierHash,
    specHash: null,
    validationIssues: [],
    confirmedByToken: dossierHash === null ? null : randomUUID(),
    confirmationPath: null,
    lastStalenessCheckAt: null,
    startedAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    version: 1,
  };
  const created = await new PgIntakeRepository().createRun(tx, run);
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return { item, run };
}

function plan(fixture: Fixture, overrides: Partial<StoredPlan> = {}): StoredPlan {
  return {
    planId: randomUUID(),
    workItem: fixture.item.externalKey ?? '',
    profile: 'default',
    variant: 'standard',
    intake: {
      id: fixture.run.id,
      origin: 'studio',
      depth: 'standard',
      dossierHash: DOSSIER_HASH,
      openBlockingQuestions: 0,
      assumptions: [],
    },
    steps: [],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: PLAN_HASH,
    risks: [],
    questions: [],
    status: 'proposed',
    approvalId: null,
    previousPlanId: null,
    amendmentReason: null,
    amendmentDiff: null,
    workspaceId: fixture.item.workspaceId,
    workItemId: fixture.item.id,
    intakeRunId: fixture.run.id,
    planHash: PLAN_HASH,
    approvedByToken: null,
    rejectionReason: null,
    startedAt: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  } as unknown as StoredPlan;
}

async function insertOk(tx: Tx, plans: PgPlanRepository, row: StoredPlan): Promise<StoredPlan> {
  const inserted = await plans.insert(tx, row);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return row;
}

async function statusOf(tx: Tx, plans: PgPlanRepository, id: string): Promise<string | undefined> {
  const found = await plans.get(tx, id);
  return found.ok ? found.value?.status : undefined;
}

describe.skipIf(!configured)('PgPlanRepository', () => {
  const plans = new PgPlanRepository();

  it('stores a plan and reads it back whole, in the right workspace', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const row = await insertOk(tx, plans, plan(fixture));
      return {
        row,
        found: await plans.get(tx, row.planId),
        none: await plans.get(tx, randomUUID()),
      };
    });
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.row);
    expect(outcome.none.ok && outcome.none.value).toBeNull();
  });

  it('lists the plans of a work item, the latest one and the open ones of an intake run', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const first = await insertOk(tx, plans, plan(fixture, { status: 'superseded' }));
      const second = await insertOk(
        tx,
        plans,
        plan(fixture, {
          createdAt: '2026-06-02T10:00:00.000Z',
          updatedAt: '2026-06-02T10:00:00.000Z',
        }),
      );
      return {
        first,
        second,
        all: await plans.listForWorkItem(tx, fixture.item.id),
        latest: await plans.latestForWorkItem(tx, fixture.item.id),
        open: await plans.listOpenForIntake(tx, fixture.run.id),
      };
    });
    expect(outcome.all.ok && outcome.all.value.map((row) => row.planId)).toEqual([
      outcome.first.planId,
      outcome.second.planId,
    ]);
    expect(outcome.latest.ok && outcome.latest.value?.planId).toBe(outcome.second.planId);
    expect(outcome.open.ok && outcome.open.value.map((row) => row.planId)).toEqual([
      outcome.second.planId,
    ]);
  });

  it('updates a plan only from the version the caller read', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const row = await insertOk(tx, plans, plan(fixture));
      const next = {
        ...row,
        status: 'rejected' as const,
        rejectionReason: 'too broad',
        version: 2,
      };
      const updated = await plans.update(tx, next, 1);
      const stale = await plans.update(tx, { ...next, version: 3 }, 1);
      const missing = await plans.update(tx, { ...next, planId: randomUUID() }, 2);
      return { next, updated, stale, missing, stored: await plans.get(tx, row.planId) };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.stored.ok && outcome.stored.value).toEqual(outcome.next);
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('approves a proposed plan and supersedes the previously approved one', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const previous = await insertOk(
        tx,
        plans,
        plan(fixture, { status: 'approved', approvedByToken: randomUUID() }),
      );
      const proposed = await insertOk(tx, plans, plan(fixture));
      const approved = await plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
      return {
        approved,
        previous: await statusOf(tx, plans, previous.planId),
        current: await plans.get(tx, proposed.planId),
      };
    });
    expect(outcome.approved.ok).toBe(true);
    expect(outcome.previous).toBe('superseded');
    expect(outcome.current.ok && outcome.current.value?.status).toBe('approved');
    expect(outcome.current.ok && outcome.current.value?.approvedByToken).not.toBeNull();
  });

  it('approves through an update and supersedes the previously approved plan', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const previous = await insertOk(
        tx,
        plans,
        plan(fixture, { status: 'approved', approvedByToken: randomUUID() }),
      );
      const proposed = await insertOk(tx, plans, plan(fixture));
      const updated = await plans.update(
        tx,
        { ...proposed, status: 'approved', approvedByToken: randomUUID(), version: 2 },
        1,
      );
      return { updated, previous: await statusOf(tx, plans, previous.planId) };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.previous).toBe('superseded');
  });

  it('refuses approval when the intake run is stale', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const proposed = await insertOk(tx, plans, plan(fixture));
      await sql`
        UPDATE public.intake_run SET status = 'stale' WHERE id = ${fixture.run.id}::uuid
      `.execute(txOf(tx));
      const approved = await plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
      return { approved, status: await statusOf(tx, plans, proposed.planId) };
    });
    expect(!outcome.approved.ok && outcome.approved.error.code).toBe('stale');
    expect(outcome.status).toBe('proposed');
  });

  it('refuses approval when the dossier changed after the plan was built', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx, `sha256:${'f'.repeat(64)}`);
      const proposed = await insertOk(tx, plans, plan(fixture));
      return plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('stale');
  });

  it('refuses approval when the plan was built from a different dossier than the current one', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const current = `sha256:${'f'.repeat(64)}`;
      const fixture = await seed(tx, current);
      const proposed = await insertOk(tx, plans, plan(fixture));
      const approved = await plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: current,
      });
      return { approved, status: await statusOf(tx, plans, proposed.planId) };
    });
    expect(!outcome.approved.ok && outcome.approved.error.code).toBe('stale');
    expect(outcome.status).toBe('proposed');
  });

  it('refuses approval while the intake run is not confirmed', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const proposed = await insertOk(tx, plans, plan(fixture));
      await sql`
        UPDATE public.intake_run
        SET status = 'gathering', confirmed_by_token = NULL
        WHERE id = ${fixture.run.id}::uuid
      `.execute(txOf(tx));
      return plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('stale');
  });

  it('refuses to approve a rejected, stale or superseded plan through an update', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const results: Record<string, string | undefined> = {};
      for (const status of ['rejected', 'stale', 'superseded'] as const) {
        const stored = await insertOk(tx, plans, plan(fixture, { status }));
        const updated = await plans.update(
          tx,
          { ...stored, status: 'approved', approvedByToken: randomUUID(), version: 2 },
          1,
        );
        results[status] = updated.ok ? 'ok' : updated.error.code;
      }
      const proposed = await insertOk(tx, plans, plan(fixture));
      const otherHash = await plans.update(
        tx,
        {
          ...proposed,
          status: 'approved',
          planHash: `sha256:${'0'.repeat(64)}`,
          approvedByToken: randomUUID(),
          version: 2,
        },
        1,
      );
      const otherDossier = await plans.update(
        tx,
        {
          ...proposed,
          status: 'approved',
          intake: { ...proposed.intake, dossierHash: `sha256:${'9'.repeat(64)}` },
          approvedByToken: randomUUID(),
          version: 2,
        },
        1,
      );
      return {
        results,
        otherHash,
        otherDossier,
        status: await statusOf(tx, plans, proposed.planId),
      };
    });
    expect(outcome.results).toEqual({
      rejected: 'conflict',
      stale: 'conflict',
      superseded: 'conflict',
    });
    expect(!outcome.otherHash.ok && outcome.otherHash.error.code).toBe('conflict');
    expect(!outcome.otherDossier.ok && outcome.otherDossier.error.code).toBe('stale');
    expect(outcome.status).toBe('proposed');
  });

  it('refuses approval while a blocking question is open', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const proposed = await insertOk(tx, plans, plan(fixture));
      await sql`
        INSERT INTO public.intake_question (intake_run_id, text, why, blocking, audience)
        VALUES (${fixture.run.id}::uuid, 'Which currency?', 'Needed for amounts', true, 'me')
      `.execute(txOf(tx));
      const blocked = await plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
      await sql`
        UPDATE public.intake_question SET status = 'answered', answer = 'EUR'
        WHERE intake_run_id = ${fixture.run.id}::uuid
      `.execute(txOf(tx));
      const unblocked = await plans.approve(tx, proposed.planId, {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      });
      return { blocked, unblocked };
    });
    expect(!outcome.blocked.ok && outcome.blocked.error.code).toBe('precondition_failed');
    expect(outcome.unblocked.ok).toBe(true);
  });

  it('refuses approval of a plan whose hash changed or that is no longer proposed', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const proposed = await insertOk(tx, plans, plan(fixture));
      const approval = {
        token: randomUUID(),
        planHash: PLAN_HASH,
        currentDossierHash: DOSSIER_HASH,
      };
      const wrongHash = await plans.approve(tx, proposed.planId, {
        ...approval,
        planHash: `sha256:${'0'.repeat(64)}`,
      });
      const first = await plans.approve(tx, proposed.planId, approval);
      const again = await plans.approve(tx, proposed.planId, approval);
      const missing = await plans.approve(tx, randomUUID(), approval);
      return { wrongHash, first, again, missing };
    });
    expect(!outcome.wrongHash.ok && outcome.wrongHash.error.code).toBe('conflict');
    expect(outcome.first.ok).toBe(true);
    expect(!outcome.again.ok && outcome.again.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('marks proposed and unstarted approved plans stale and leaves a plan with a running run alone', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const proposed = await insertOk(tx, plans, plan(fixture));
      const rejected = await insertOk(tx, plans, plan(fixture, { status: 'rejected' }));
      const idle = await insertOk(
        tx,
        plans,
        plan(fixture, { status: 'approved', approvedByToken: randomUUID() }),
      );
      const changed = await plans.markStaleForIntake(tx, fixture.run.id);

      const other = await seed(tx);
      const running = await insertOk(
        tx,
        plans,
        plan(other, { status: 'approved', approvedByToken: randomUUID() }),
      );
      await sql`
        INSERT INTO public.run (work_item_id, workflow_key, workflow_version, plan_id, plan_hash, status, runner, usage)
        VALUES (${other.item.id}::uuid, 'feature-task', '1.0.0', ${running.planId}::uuid,
                ${PLAN_HASH}, 'running', 'manual', '{}'::jsonb)
      `.execute(txOf(tx));
      const unchanged = await plans.markStaleForIntake(tx, other.run.id);
      return {
        changed,
        ids: { proposed: proposed.planId, idle: idle.planId },
        statuses: {
          proposed: await statusOf(tx, plans, proposed.planId),
          idle: await statusOf(tx, plans, idle.planId),
          rejected: await statusOf(tx, plans, rejected.planId),
          running: await statusOf(tx, plans, running.planId),
        },
        unchanged,
      };
    });
    expect(outcome.changed.ok && [...outcome.changed.value].sort()).toEqual(
      [outcome.ids.proposed, outcome.ids.idle].sort(),
    );
    expect(outcome.statuses).toEqual({
      proposed: 'stale',
      idle: 'stale',
      rejected: 'rejected',
      running: 'approved',
    });
    expect(outcome.unchanged.ok && outcome.unchanged.value).toEqual([]);
  });
});

function request(fixture: Fixture, overrides: Partial<AgentRequestRow> = {}): AgentRequestRow {
  return {
    id: randomUUID(),
    workspaceId: fixture.item.workspaceId,
    workItemId: fixture.item.id,
    projectId: 'project-1',
    requestedBy: 'person.owner',
    agentKey: 'security-reviewer',
    mode: 'require',
    createdAt: '2026-06-01T10:00:00.000Z',
    waivedByPlanId: null,
    waiverReason: null,
    ...overrides,
  };
}

describe.skipIf(!configured)('PgAgentRequestRepository', () => {
  const requests = new PgAgentRequestRepository();
  const plans = new PgPlanRepository();

  it('stores requests per work item and filters them by project', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const mine = request(fixture);
      const other = request(fixture, {
        agentKey: 'doc-writer',
        projectId: 'project-2',
        mode: 'exclude',
      });
      await requests.insert(tx, mine);
      await requests.insert(tx, other);
      return {
        mine,
        other,
        project1: await requests.forWorkItem(tx, fixture.item.id, 'project-1'),
        project2: await requests.forWorkItem(tx, fixture.item.id, 'project-2'),
        elsewhere: await requests.forWorkItem(tx, randomUUID(), 'project-1'),
      };
    });
    expect(outcome.project1.ok && outcome.project1.value).toEqual([outcome.mine]);
    expect(outcome.project2.ok && outcome.project2.value).toEqual([outcome.other]);
    expect(outcome.elsewhere.ok && outcome.elsewhere.value).toEqual([]);
  });

  it('replaces the mode when the same agent is requested again for the work item', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const first = request(fixture);
      await requests.insert(tx, first);
      await requests.insert(tx, request(fixture, { mode: 'prefer' }));
      return requests.forWorkItem(tx, fixture.item.id, 'project-1');
    });
    expect(outcome.ok && outcome.value).toHaveLength(1);
    expect(outcome.ok && outcome.value[0]?.mode).toBe('prefer');
  });

  it('clears a waiver when the mode changes and keeps it when the mode is unchanged', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const row = request(fixture);
      await requests.insert(tx, row);
      const waiving = await insertOk(tx, plans, plan(fixture));
      await requests.recordWaiver(tx, row.id, waiving.planId, 'not needed here');
      await requests.insert(tx, request(fixture));
      const sameMode = await requests.forWorkItem(tx, fixture.item.id, 'project-1');
      await requests.insert(tx, request(fixture, { mode: 'prefer' }));
      const changed = await requests.forWorkItem(tx, fixture.item.id, 'project-1');
      return { sameMode, changed };
    });
    expect(outcome.sameMode.ok && outcome.sameMode.value[0]?.waiverReason).toBe('not needed here');
    expect(outcome.changed.ok && outcome.changed.value[0]?.waivedByPlanId).toBeNull();
    expect(outcome.changed.ok && outcome.changed.value[0]?.waiverReason).toBeNull();
  });

  it('refuses a request for an agent another project already requested on the work item', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      await requests.insert(tx, request(fixture));
      const clash = await requests.insert(tx, request(fixture, { projectId: 'project-2' }));
      return { clash, listed: await requests.forWorkItem(tx, fixture.item.id, 'project-1') };
    });
    expect(!outcome.clash.ok && outcome.clash.error.code).toBe('conflict');
    expect(outcome.listed.ok && outcome.listed.value).toHaveLength(1);
  });

  it('records the plan and reason that waive a required agent', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const fixture = await seed(tx);
      const row = request(fixture);
      await requests.insert(tx, row);
      const waiving = await insertOk(tx, plans, plan(fixture));
      const waived = await requests.recordWaiver(tx, row.id, waiving.planId, 'not needed here');
      const missing = await requests.recordWaiver(tx, randomUUID(), waiving.planId, 'unknown');
      return {
        row,
        waivingId: waiving.planId,
        waived,
        missing,
        listed: await requests.forWorkItem(tx, fixture.item.id, 'project-1'),
      };
    });
    expect(outcome.waived.ok).toBe(true);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.listed.ok && outcome.listed.value).toEqual([
      { ...outcome.row, waivedByPlanId: outcome.waivingId, waiverReason: 'not needed here' },
    ]);
  });
});
