// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { StoredTicketSourceSnapshot, WorkItem } from '@ambrosio/app-work';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import {
  PgTicketLinkLookup,
  PgTicketSourceSnapshotRepository,
  PgWorkItemRepository,
} from './work-items.js';

const configured = process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined;

function item(workspaceId: string, overrides: Partial<WorkItem> = {}): WorkItem {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    workspaceId,
    source: 'ticket',
    origin: 'imported',
    importedVia: 'key',
    ticketProvider: 'tracker',
    externalKey: `KEY-${id.slice(0, 8)}`,
    title: 'Refund flow',
    status: 'inbox',
    intakeSubstate: null,
    intakeReturnedFromWaiting: false,
    repo: 'payments',
    priority: null,
    readiness: null,
    profileKey: null,
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
    ...overrides,
  };
}

function snapshot(
  workItemId: string,
  externalKey: string,
  overrides: Partial<StoredTicketSourceSnapshot> = {},
): StoredTicketSourceSnapshot {
  return {
    id: randomUUID(),
    workItemId,
    provider: 'tracker',
    issueKey: externalKey,
    fetchedAt: new Date('2026-06-01T10:00:00.000Z'),
    payloadHash: `sha256:${randomUUID()}`,
    providerFields: { summary: 'Refund flow' },
    comments: [],
    changelog: [],
    links: [],
    externalLinks: [],
    attachmentsMeta: [],
    classification: 'internal',
    skippedFields: [],
    ...overrides,
  };
}

async function insertRun(
  tx: Tx,
  workItemId: string,
  status: string,
  workflowKey = 'feature-task',
): Promise<void> {
  await sql`
    INSERT INTO public.run (work_item_id, workflow_key, workflow_version, status, runner, usage)
    VALUES (${workItemId}::uuid, ${workflowKey}, '1.0.0', ${status}, 'manual', '{}'::jsonb)
  `.execute(txOf(tx));
}

async function saved(tx: Tx, repo: PgWorkItemRepository, row: WorkItem): Promise<WorkItem> {
  await repo.save(tx, row);
  return row;
}

describe.skipIf(!configured)('PgWorkItemRepository', () => {
  const items = new PgWorkItemRepository();

  it('stores a work item and reads it back by id and by external key', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(
        tx,
        items,
        item(workspace, {
          readiness: { definitionOfReady: 'fails', missing: ['acceptance'], blocking: [] },
          profileKey: 'feature-task',
          priority: 'high',
        }),
      );
      const byId = await items.get(tx, workspace, row.id);
      const byKey = await items.findByExternalKey(tx, workspace, row.externalKey ?? '');
      return { row, byId, byKey };
    });
    expect(outcome.byId.ok && outcome.byId.value).toEqual(outcome.row);
    expect(outcome.byKey).toEqual(outcome.row);
  });

  it('keeps the first item when the same external key is imported again in one workspace', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const first = await saved(tx, items, item(workspace, { externalKey: 'SAME-1' }));
      await items.save(tx, item(workspace, { externalKey: 'SAME-1', title: 'Second import' }));
      const listed = await items.list(tx, workspace, {});
      return { first, listed };
    });
    expect(outcome.listed.ok && outcome.listed.value).toEqual([outcome.first]);
  });

  it('treats the same external key in another workspace as a separate item', async () => {
    const one = randomUUID();
    const two = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      await items.save(tx, item(one, { externalKey: 'SHARED-1' }));
      await items.save(tx, item(two, { externalKey: 'SHARED-1' }));
      return {
        inOne: await items.list(tx, one, {}),
        inTwo: await items.list(tx, two, {}),
        foreign: await items.findByExternalKey(tx, randomUUID(), 'SHARED-1'),
      };
    });
    expect(outcome.inOne.ok && outcome.inOne.value).toHaveLength(1);
    expect(outcome.inTwo.ok && outcome.inTwo.value).toHaveLength(1);
    expect(outcome.foreign).toBeNull();
  });

  it('never returns an item to another workspace', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(randomUUID()));
      return items.get(tx, randomUUID(), row.id);
    });
    expect(outcome.ok && outcome.value).toBeNull();
  });

  it('updates an existing item by id and filters the list by status', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(workspace));
      await items.save(tx, { ...row, status: 'ready', title: 'Renamed' });
      return {
        ready: await items.list(tx, workspace, { status: 'ready' }),
        inbox: await items.list(tx, workspace, { status: 'inbox' }),
      };
    });
    expect(outcome.ready.ok && outcome.ready.value.map((row) => row.title)).toEqual(['Renamed']);
    expect(outcome.inbox.ok && outcome.inbox.value).toEqual([]);
  });

  it('rejects an empty workspace id before running any SQL', async () => {
    const outcome = await rolledBackAs('app', (tx) => items.list(tx, '', {}));
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('leaves terminal items out of the queue candidates', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      await items.save(tx, item(workspace, { status: 'inbox' }));
      await items.save(tx, item(workspace, { status: 'done' }));
      await items.save(tx, item(workspace, { status: 'abandoned' }));
      await items.save(tx, item(workspace, { status: 'running' }));
      return items.listQueueCandidates(tx, workspace);
    });
    expect(outcome.ok && outcome.value.map((row) => row.status).sort()).toEqual([
      'inbox',
      'running',
    ]);
  });

  it('derives the returned-from-waiting flag from recorded state changes', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const gathering = await saved(
        tx,
        items,
        item(workspace, { status: 'intake', intakeSubstate: 'gathering' }),
      );
      const before = await items.get(tx, workspace, gathering.id);
      await sql`
        INSERT INTO public.event (type, aggregate, aggregate_id, payload, actor, occurred_at)
        VALUES (
          'work.state_changed', 'work_item', ${gathering.id}, ${JSON.stringify({
            fromIntakeSubstate: 'waiting_for_me',
            toIntakeSubstate: 'gathering',
          })}::jsonb, 'person.owner', now()
        )
      `.execute(txOf(tx));
      const after = await items.get(tx, workspace, gathering.id);
      return { before, after };
    });
    expect(outcome.before.ok && outcome.before.value?.intakeReturnedFromWaiting).toBe(false);
    expect(outcome.after.ok && outcome.after.value?.intakeReturnedFromWaiting).toBe(true);
  });

  it('counts running implementation runs per workspace and leaves spec-first runs out', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(workspace, { repo: 'payments' }));
      const other = await saved(tx, items, item(workspace, { repo: 'billing' }));
      const foreign = await saved(tx, items, item(randomUUID(), { repo: 'payments' }));
      await insertRun(tx, row.id, 'running');
      await insertRun(tx, row.id, 'queued');
      await insertRun(tx, row.id, 'running', 'egm');
      await insertRun(tx, other.id, 'running');
      await insertRun(tx, foreign.id, 'running');
      return {
        implementation: await items.countRunningImplementationRuns(tx, workspace),
        payments: await items.countRunningRunsOnRepo(tx, workspace, 'payments'),
        billing: await items.countRunningRunsOnRepo(tx, workspace, 'billing'),
        none: await items.countRunningRunsOnRepo(tx, workspace, null),
      };
    });
    expect(outcome).toEqual({ implementation: 2, payments: 2, billing: 1, none: 0 });
  });
});

describe.skipIf(!configured)('PgTicketSourceSnapshotRepository', () => {
  const items = new PgWorkItemRepository();
  const snapshots = new PgTicketSourceSnapshotRepository();

  it('stores one snapshot per payload hash and counts them for the work item', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(workspace, { externalKey: 'SNAP-1' }));
      const first = snapshot(row.id, 'SNAP-1', { payloadHash: 'sha256:aaa' });
      await snapshots.insert(tx, first);
      await snapshots.insert(tx, { ...first, id: randomUUID() });
      const countAfterRepeat = await snapshots.countForWorkItem(tx, row.id);
      await snapshots.insert(
        tx,
        snapshot(row.id, 'SNAP-1', {
          payloadHash: 'sha256:bbb',
          fetchedAt: new Date('2026-06-02T10:00:00.000Z'),
        }),
      );
      const latest = await snapshots.latest(tx, 'tracker', 'SNAP-1');
      return { countAfterRepeat, total: await snapshots.countForWorkItem(tx, row.id), latest };
    });
    expect(outcome.countAfterRepeat).toBe(1);
    expect(outcome.total).toBe(2);
    expect(outcome.latest.ok && outcome.latest.value?.payloadHash).toBe('sha256:bbb');
  });

  it('refuses a restricted snapshot before storing anything', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(workspace, { externalKey: 'SNAP-2' }));
      let code = 'none';
      try {
        await snapshots.insert(
          tx,
          snapshot(row.id, 'SNAP-2', {
            classification: 'restricted' as unknown as StoredTicketSourceSnapshot['classification'],
          }),
        );
      } catch (error) {
        code = (error as { failure?: { code?: string } }).failure?.code ?? 'unknown';
      }
      return { code, stored: await snapshots.countForWorkItem(tx, row.id) };
    });
    expect(outcome).toEqual({ code: 'validation_failed', stored: 0 });
  });

  it('records the ids of skipped fields without their values', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = await saved(tx, items, item(workspace, { externalKey: 'SNAP-3' }));
      await snapshots.insert(
        tx,
        snapshot(row.id, 'SNAP-3', {
          providerFields: { summary: 'Refund flow' },
          skippedFields: ['customfield_secret'],
        }),
      );
      const stored = await sql<{ provider_fields: Record<string, unknown> }>`
        SELECT provider_fields FROM public.ticket_source_snapshot WHERE external_key = 'SNAP-3'
      `.execute(txOf(tx));
      const latest = await snapshots.latest(tx, 'tracker', 'SNAP-3');
      return { raw: stored.rows[0]?.provider_fields, latest };
    });
    expect(outcome.raw).toEqual({
      summary: 'Refund flow',
      __skippedFieldIds: ['customfield_secret'],
    });
    expect(JSON.stringify(outcome.raw)).not.toContain('secret-value');
    expect(outcome.latest.ok && outcome.latest.value?.skippedFields).toEqual([
      'customfield_secret',
    ]);
    expect(outcome.latest.ok && outcome.latest.value?.providerFields).toEqual({
      summary: 'Refund flow',
    });
  });
});

describe.skipIf(!configured)('PgTicketLinkLookup', () => {
  const links = new PgTicketLinkLookup();

  it('finds a published link only inside its own workspace', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const draft = await sql<{ id: string }>`
        INSERT INTO public.ticket_draft (workspace_id, created_by, flavour_key, flavour_version)
        VALUES (${workspace}::uuid, 'person.owner', 'feature', '1.0.0')
        RETURNING id
      `.execute(txOf(tx));
      await sql`
        INSERT INTO public.ticket_link (draft_id, external_key, provider, spec_version)
        VALUES (${draft.rows[0]?.id ?? ''}::uuid, 'LINK-1', 'tracker', 1)
      `.execute(txOf(tx));
      return {
        own: await links.hasTicketLink(tx, workspace, 'LINK-1'),
        foreign: await links.hasTicketLink(tx, randomUUID(), 'LINK-1'),
        unknown: await links.hasTicketLink(tx, workspace, 'LINK-2'),
      };
    });
    expect(outcome).toEqual({ own: true, foreign: false, unknown: false });
  });
});
