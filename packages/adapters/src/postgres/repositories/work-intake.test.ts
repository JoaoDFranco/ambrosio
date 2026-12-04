// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type {
  IntakeRunRow,
  IntakeSourceRow,
  IntakeToolRow,
  QuestionWithTopic,
  WorkItem,
} from '@ambrosio/app-work';
import type { IntakeDossier } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import { PgIntakeRepository, PgIntakeToolRepository } from './work-intake.js';
import { PgWorkItemRepository } from './work-items.js';

const configured = process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined;
const SHA = `sha256:${'a'.repeat(64)}`;
const GIT_SHA = 'b'.repeat(40);

async function seedItem(tx: Tx, workspaceId: string): Promise<WorkItem> {
  const id = randomUUID();
  const row: WorkItem = {
    id,
    workspaceId,
    source: 'ticket',
    origin: 'imported',
    importedVia: 'key',
    ticketProvider: 'tracker',
    externalKey: `KEY-${id.slice(0, 8)}`,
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
  await new PgWorkItemRepository().save(tx, row);
  return row;
}

function runRow(item: WorkItem, overrides: Partial<IntakeRunRow> = {}): IntakeRunRow {
  return {
    id: randomUUID(),
    workspaceId: item.workspaceId,
    workItemId: item.id,
    projectId: 'project-1',
    origin: 'studio',
    depth: 'standard',
    depthReasons: [],
    budget: { depth: 'standard', minutes: 30, researchers: 2, spentMinutes: 4 },
    snapshotId: randomUUID(),
    snapshotHash: SHA,
    brainWatermark: 7,
    repoShas: { payments: GIT_SHA },
    status: 'gathering',
    round: 1,
    suggestion: null,
    deferredQuestions: 0,
    inputs: {
      ticketSnapshotHash: SHA,
      commentsHash: SHA,
      answersHash: SHA,
      sourcesHash: SHA,
      brainWatermark: 7,
      repositoryShas: { payments: GIT_SHA },
    },
    dossierHash: null,
    specHash: null,
    validationIssues: [],
    confirmedByToken: null,
    confirmationPath: null,
    lastStalenessCheckAt: null,
    startedAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function question(
  intakeRunId: string,
  overrides: Partial<QuestionWithTopic> = {},
): QuestionWithTopic {
  return {
    intakeRunId,
    id: randomUUID(),
    text: 'Which currency?',
    why: 'The amount format depends on it',
    checkedRefs: ['ticket:KEY-1'],
    options: ['EUR', 'USD'],
    assumption: null,
    blocking: true,
    audience: 'me',
    channel: 'console',
    status: 'open',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    topic: 'hygiene',
    ...overrides,
  };
}

function source(intakeRunId: string, overrides: Partial<IntakeSourceRow> = {}): IntakeSourceRow {
  return {
    id: randomUUID(),
    intakeRunId,
    kind: 'tool_call',
    ref: 'doc:1',
    tool: 'search',
    query: null,
    resultHash: SHA,
    classification: 'internal',
    status: 'read',
    fetchedAt: '2026-06-01T10:05:00.000Z',
    forbidden: false,
    failureReason: null,
    ...overrides,
  };
}

function tool(projectId: string, overrides: Partial<IntakeToolRow> = {}): IntakeToolRow {
  return {
    id: randomUUID(),
    projectId,
    server: 'docs',
    tool: 'search',
    capability: 'read',
    status: 'suggested',
    description: null,
    lastSeenAt: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

function dossier(intakeId: string): IntakeDossier {
  return {
    schema: 'ambrosio.intake-dossier@1',
    intakeId,
    workItem: 'KEY-1',
    origin: 'studio',
    depth: 'standard',
    depthReasons: ['default depth'],
    inputs: {
      ticketSnapshot: 'snap-1',
      snapshotHash: SHA,
      brainWatermark: 7,
      repos: { payments: GIT_SHA },
    },
    spec: {
      flavour: 'standard',
      status: 'refreshed',
      sections: { summary: { text: 'Add the behaviour.', sources: ['ticket:KEY-1'] } },
    },
    facts: [],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    questions: [],
    assumptions: [],
    recommendation: { workKind: 'feature', profiles: [], repos: ['payments'] },
    usage: { toolCalls: 1, minutes: 3 },
    hash: SHA,
  };
}

describe.skipIf(!configured)('PgIntakeRepository', () => {
  const intake = new PgIntakeRepository();

  it('stores an intake run and maps every working status back unchanged', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, workspace);
      const rows: IntakeRunRow[] = [];
      for (const status of ['gathering', 'ready', 'validation_failed', 'waiting'] as const) {
        const row = runRow(item, { status });
        await intake.createRun(tx, row);
        rows.push(row);
      }
      const read = [];
      for (const row of rows) {
        read.push(await intake.getRun(tx, row.id));
      }
      return { rows, read };
    });
    outcome.rows.forEach((row, index) => {
      const found = outcome.read[index];
      expect(found?.ok && found.value).toEqual(row);
    });
  });

  it('returns the most recently created run of a work item as the latest', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      await intake.createRun(tx, runRow(item));
      const second = runRow(item, { startedAt: '2026-06-02T10:00:00.000Z' });
      await intake.createRun(tx, second);
      return { second, latest: await intake.latestForWorkItem(tx, item.id) };
    });
    expect(outcome.latest.ok && outcome.latest.value?.id).toBe(outcome.second.id);
  });

  it('refuses to start an imported intake at baseline depth', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      return intake.createRun(
        tx,
        runRow(item, {
          origin: 'imported',
          depth: 'baseline',
          budget: { depth: 'baseline', minutes: 5, researchers: 1, spentMinutes: 0 },
        }),
      );
    });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('accepts an imported intake lowered to standard depth with a reason', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item, { origin: 'imported', depth: 'standard' });
      const created = await intake.createRun(tx, {
        ...row,
        loweredReason: 'owner chose a shorter run',
      });
      const stored = await sql<{ depth_lowered_reason: string | null }>`
        SELECT depth_lowered_reason FROM public.intake_run WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { created, found: await intake.getRun(tx, row.id), row, stored };
    });
    expect(outcome.created.ok).toBe(true);
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.row);
    expect(outcome.stored.rows[0]?.depth_lowered_reason).toBe('owner chose a shorter run');
  });

  it('refuses an imported intake below deep depth without a lowering reason', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item, { origin: 'imported', depth: 'standard' });
      return {
        missing: await intake.createRun(tx, row),
        blank: await intake.createRun(tx, { ...row, loweredReason: '   ' }),
      };
    });
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('validation_failed');
    expect(!outcome.blank.ok && outcome.blank.error.code).toBe('validation_failed');
  });

  it('updates a run only from the version the caller read', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      const next = { ...row, round: 2, version: 2, updatedAt: '2026-06-01T11:00:00.000Z' };
      const updated = await intake.updateRun(tx, next, 1);
      const stored = await intake.getRun(tx, row.id);
      const stale = await intake.updateRun(tx, { ...next, round: 3, version: 3 }, 1);
      const missing = await intake.updateRun(tx, { ...next, id: randomUUID() }, 2);
      return { next, updated, stored, stale, missing };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.stored.ok && outcome.stored.value).toEqual(outcome.next);
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('confirms a run with its token and dossier hash and reads it back as confirmed', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      await intake.saveDossier(tx, row.id, dossier(row.id), SHA);
      const confirmed = {
        ...row,
        status: 'confirmed' as const,
        dossierHash: SHA,
        confirmedByToken: randomUUID(),
        confirmationPath: 'publish_time' as const,
        version: 2,
      };
      const result = await intake.updateRun(tx, confirmed, 1);
      return { result, confirmed, found: await intake.getRun(tx, row.id) };
    });
    expect(outcome.result.ok).toBe(true);
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.confirmed);
  });

  it('reports a confirmation against a different dossier or a stale run as stale', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      await intake.saveDossier(tx, row.id, dossier(row.id), SHA);
      const confirmed = {
        ...row,
        status: 'confirmed' as const,
        dossierHash: `sha256:${'c'.repeat(64)}`,
        confirmedByToken: randomUUID(),
        confirmationPath: 'publish_time' as const,
        version: 2,
      };
      const wrongDossier = await intake.updateRun(tx, confirmed, 1);
      await sql`UPDATE public.intake_run SET status = 'stale' WHERE id = ${row.id}::uuid`.execute(
        txOf(tx),
      );
      const staleRun = await intake.updateRun(tx, { ...confirmed, dossierHash: SHA }, 1);
      return { wrongDossier, staleRun };
    });
    expect(!outcome.wrongDossier.ok && outcome.wrongDossier.error.code).toBe('stale');
    expect(!outcome.staleRun.ok && outcome.staleRun.error.code).toBe('stale');
  });

  it('stores a snapshot once per payload hash and links it to the run', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const first = runRow(item);
      const second = runRow(item);
      await intake.createRun(tx, first);
      await intake.createRun(tx, second);
      const snapshot = {
        provider: 'tracker',
        externalKey: item.externalKey ?? '',
        fetchedAt: new Date('2026-06-01T10:00:00.000Z'),
        payloadHash: SHA,
        providerFields: { summary: 'Refund flow' },
        comments: [],
        changelog: [],
        links: [],
        externalLinks: [],
        attachmentsMeta: [],
      };
      const firstId = randomUUID();
      await intake.saveSnapshot(tx, {
        id: firstId,
        intakeRunId: first.id,
        payloadHash: SHA,
        snapshot,
      });
      await intake.saveSnapshot(tx, {
        id: randomUUID(),
        intakeRunId: second.id,
        payloadHash: SHA,
        snapshot,
      });
      const count = await sql<{ total: string }>`
        SELECT count(*) AS total FROM public.ticket_source_snapshot WHERE payload_hash = ${SHA}
      `.execute(txOf(tx));
      return {
        firstId,
        count: Number(count.rows[0]?.total),
        forFirst: await intake.getSnapshot(tx, first.id),
        forSecond: await intake.getSnapshot(tx, second.id),
        none: await intake.getSnapshot(tx, randomUUID()),
      };
    });
    expect(outcome.count).toBe(1);
    expect(outcome.forFirst.ok && outcome.forFirst.value?.id).toBe(outcome.firstId);
    expect(outcome.forSecond.ok && outcome.forSecond.value?.id).toBe(outcome.firstId);
    expect(outcome.none.ok && outcome.none.value).toBeNull();
  });

  it('records sources in order and keeps the refusal note of a forbidden tool call', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      const read = source(row.id, { fetchedAt: '2026-06-01T10:05:00.000Z' });
      const refused = source(row.id, {
        status: 'skipped',
        forbidden: true,
        failureReason: 'tool not approved',
        fetchedAt: '2026-06-01T10:06:00.000Z',
      });
      const restricted = source(row.id, {
        classification: 'restricted',
        status: 'skipped',
        resultHash: null,
        fetchedAt: '2026-06-01T10:07:00.000Z',
      });
      for (const entry of [restricted, read, refused]) {
        await intake.addSource(tx, entry);
      }
      return {
        expected: [read, refused, restricted],
        listed: await intake.listSources(tx, row.id),
      };
    });
    expect(outcome.listed.ok && outcome.listed.value).toEqual(outcome.expected);
  });

  it('refuses a restricted source that was not skipped', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      return intake.addSource(tx, source(row.id, { classification: 'restricted', status: 'read' }));
    });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('keeps questions in round order and updates one in place by id', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      const first = question(row.id);
      const second = question(row.id, {
        blocking: false,
        topic: 'scope' as QuestionWithTopic['topic'],
      });
      const later = question(row.id);
      await intake.saveQuestions(tx, row.id, 1, [first, second]);
      await intake.saveQuestions(tx, row.id, 2, [later]);
      const answered = {
        ...first,
        status: 'answered' as const,
        answer: 'EUR',
        answeredBy: 'person.owner',
        answeredAt: '2026-06-01T11:00:00.000Z',
      };
      await intake.saveQuestions(tx, row.id, 1, [answered]);
      return { answered, second, later, listed: await intake.listQuestions(tx, row.id) };
    });
    expect(outcome.listed.ok && outcome.listed.value).toEqual([
      { ...outcome.answered, round: 1 },
      { ...outcome.second, round: 1 },
      { ...outcome.later, round: 2 },
    ]);
  });

  it('rejects a question round below one', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      return intake.saveQuestions(tx, row.id, 0, [question(row.id)]);
    });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('round-trips a dossier and reports a stored dossier of the wrong shape as a schema mismatch', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx, randomUUID());
      const row = runRow(item);
      await intake.createRun(tx, row);
      const empty = await intake.getDossier(tx, row.id);
      const stored = dossier(row.id);
      await intake.saveDossier(tx, row.id, stored, SHA);
      const found = await intake.getDossier(tx, row.id);
      await sql`
        UPDATE public.intake_run SET dossier_json = '{"schema":"other"}'::jsonb WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { stored, empty, found, broken: await intake.getDossier(tx, row.id) };
    });
    expect(outcome.empty.ok && outcome.empty.value).toBeNull();
    expect(outcome.found.ok && outcome.found.value).toEqual({ dossier: outcome.stored, hash: SHA });
    expect(!outcome.broken.ok && outcome.broken.error.code).toBe('schema_mismatch');
  });
});

describe.skipIf(!configured)('PgIntakeToolRepository', () => {
  const tools = new PgIntakeToolRepository();

  it('suggests a newly seen tool and keeps the decision when it is seen again', async () => {
    const project = `project-${randomUUID()}`;
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = tool(project);
      await tools.upsertSuggested(tx, row);
      const suggested = await tools.get(tx, row.id);
      await tools.decide(tx, row.id, 'approved', '2026-06-01T12:00:00.000Z');
      await tools.upsertSuggested(
        tx,
        tool(project, { id: randomUUID(), lastSeenAt: '2026-06-03T10:00:00.000Z' }),
      );
      return { suggested, listed: await tools.list(tx, project) };
    });
    expect(outcome.suggested.ok && outcome.suggested.value?.status).toBe('suggested');
    expect(outcome.listed.ok && outcome.listed.value).toHaveLength(1);
    expect(outcome.listed.ok && outcome.listed.value[0]?.status).toBe('approved');
    expect(outcome.listed.ok && outcome.listed.value[0]?.lastSeenAt).toBe(
      '2026-06-03T10:00:00.000Z',
    );
  });

  it('returns an approved tool to suggested when it is seen again with write capability', async () => {
    const project = `project-${randomUUID()}`;
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = tool(project);
      await tools.upsertSuggested(tx, row);
      await tools.decide(tx, row.id, 'approved', '2026-06-01T12:00:00.000Z');
      await tools.upsertSuggested(tx, tool(project, { id: randomUUID(), capability: 'write' }));
      const stored = await sql<{ status: string; decided_at: Date | null; capability: string }>`
        SELECT status, decided_at, capability FROM public.intake_tool WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { stored: stored.rows[0], approved: await tools.approvedFor(tx, project) };
    });
    expect(outcome.stored?.capability).toBe('write');
    expect(outcome.stored?.status).toBe('suggested');
    expect(outcome.stored?.decided_at).toBeNull();
    expect(outcome.approved.ok && outcome.approved.value).toHaveLength(0);
  });

  it('refuses to approve a tool that is not read-only', async () => {
    const project = `project-${randomUUID()}`;
    const outcome = await rolledBackAs('app', async (tx) => {
      const write = tool(project, { tool: 'create', capability: 'write' });
      const unknown = tool(project, { tool: 'mystery', capability: 'unknown' });
      await tools.upsertSuggested(tx, write);
      await tools.upsertSuggested(tx, unknown);
      const denied = await tools.decide(tx, write.id, 'denied', '2026-06-01T12:00:00.000Z');
      return {
        denied,
        approveWrite: await tools.decide(tx, write.id, 'approved', '2026-06-01T12:00:00.000Z'),
        approveUnknown: await tools.decide(tx, unknown.id, 'approved', '2026-06-01T12:00:00.000Z'),
        missing: await tools.decide(tx, randomUUID(), 'approved', '2026-06-01T12:00:00.000Z'),
      };
    });
    expect(outcome.denied.ok).toBe(true);
    expect(!outcome.approveWrite.ok && outcome.approveWrite.error.code).toBe('invariant_violated');
    expect(!outcome.approveUnknown.ok && outcome.approveUnknown.error.code).toBe(
      'invariant_violated',
    );
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('allows only approved read tools of the project', async () => {
    const project = `project-${randomUUID()}`;
    const outcome = await rolledBackAs('app', async (tx) => {
      const approved = tool(project, { tool: 'search' });
      const denied = tool(project, { tool: 'fetch' });
      const pending = tool(project, { tool: 'list' });
      const write = tool(project, { tool: 'create', capability: 'write' });
      const elsewhere = tool(`other-${project}`, { tool: 'search' });
      for (const row of [approved, denied, pending, write, elsewhere]) {
        await tools.upsertSuggested(tx, row);
      }
      await tools.decide(tx, approved.id, 'approved', '2026-06-01T12:00:00.000Z');
      await tools.decide(tx, denied.id, 'denied', '2026-06-01T12:00:00.000Z');
      await tools.decide(tx, elsewhere.id, 'approved', '2026-06-01T12:00:00.000Z');
      return tools.approvedFor(tx, project);
    });
    expect(outcome.ok && outcome.value).toEqual([
      {
        server: 'docs',
        tool: 'search',
        capability: 'read',
        status: 'approved',
        profileKey: project,
      },
    ]);
  });
});
