// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { GateVerdictName } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { PgChangesetsRepository } from './changesets-repo.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import {
  createGate,
  explain,
  planNodes,
  resetRole,
  seedBulkUnits,
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
  settlesWithin,
} from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';

const AT = '2026-06-01T10:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

let counter = 0;

function nextId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0xc5e000 + counter).toString(16).padStart(12, '0')}`;
}

function batchHash(): string {
  counter += 1;
  return `sha256:${counter.toString(16).padStart(64, '0')}`;
}

describe.skipIf(!databaseTestsConfigured())('PgChangesetsRepository', () => {
  const changesets = new PgChangesetsRepository();

  async function asReview(tx: Tx): Promise<void> {
    await resetRole(tx);
    await setLocalRole(tx, 'review');
  }

  async function asRead(tx: Tx): Promise<void> {
    await resetRole(tx);
    await setLocalRole(tx, 'read');
  }

  async function stage(tx: Tx, proposalIds: readonly string[] = [nextId()]): Promise<string> {
    const id = nextId();
    const created = await changesets.createStaged(tx, {
      id,
      batchHash: batchHash(),
      proposalIds,
      stagedAt: AT,
      stagedBy: 'tester',
    });
    if (!created.ok) {
      throw new Error(created.error.message);
    }
    return id;
  }

  async function gate(tx: Tx, id: string, verdict: GateVerdictName): Promise<void> {
    const claimed = await changesets.claimGate(tx, id, { until: FUTURE, now: AT });
    if (!claimed.ok || claimed.value === null) {
      throw new Error('gate was not claimed');
    }
    const recorded = await changesets.recordGate(tx, id, {
      token: claimed.value.token,
      gateRunId: nextId(),
      verdict,
      jevMinConf: null,
    });
    if (!recorded.ok) {
      throw new Error(recorded.error.message);
    }
  }

  async function publishPassed(tx: Tx, id: string): Promise<number> {
    await gate(tx, id, 'pass');
    await changesets.lockPublishOrder(tx);
    const published = await changesets.publish(tx, id, 'staged', { at: AT });
    if (!published.ok) {
      throw new Error(published.error.message);
    }
    return published.value.watermark;
  }

  it('stores a staged changeset and reads it back', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const proposalId = nextId();
      const id = await stage(tx, [proposalId]);
      return {
        id,
        proposalId,
        row: await changesets.get(tx, id),
        missing: await changesets.get(tx, nextId()),
      };
    });
    expect(seen.row.ok && seen.row.value).toMatchObject({
      id: seen.id,
      status: 'staged',
      gateVerdict: null,
      proposalIds: [seen.proposalId],
      watermark: null,
      revertWatermark: null,
      stagedBy: 'tester',
    });
    expect(seen.missing.ok && seen.missing.value).toBeNull();
  });

  it('keeps a staged revision invisible to the read pool until the changeset is published', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'changesets'));
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await resetRole(tx);
      const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: id });
      await asRead(tx);
      const staged = await changesets.latestVisibleRevisionId(tx, unit.id);
      await asReview(tx);
      const stagedUnits = await changesets.unitsWithStagedRevision(tx, [unit.id]);
      await publishPassed(tx, id);
      await asRead(tx);
      const published = await changesets.latestVisibleRevisionId(tx, unit.id);
      return { revisionId, staged, stagedUnits, published, unitId: unit.id };
    });
    expect(seen.staged.ok && seen.staged.value).toBeNull();
    expect(seen.stagedUnits.ok && seen.stagedUnits.value).toEqual([seen.unitId]);
    expect(seen.published.ok && seen.published.value).toBe(seen.revisionId);
  });

  it('appends a revert watermark, deletes nothing and hides the revision again', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const unit = await seedUnit(tx, await seedWorkspace(tx, 'changesets'));
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await resetRole(tx);
      await seedRevision(tx, unit.id, 1, { changesetId: id });
      await asReview(tx);
      const watermark = await publishPassed(tx, id);
      const reverted = await changesets.markReverted(tx, id, '2026-06-02T10:00:00.000Z');
      const again = await changesets.markReverted(tx, id, AT);
      const row = await changesets.get(tx, id);
      const revisions = await changesets.revisionsOf(tx, id);
      await asRead(tx);
      return {
        watermark,
        reverted,
        again,
        row,
        revisions,
        visible: await changesets.latestVisibleRevisionId(tx, unit.id),
      };
    });
    expect(seen.reverted.ok && seen.reverted.value.revertWatermark).toBeGreaterThan(seen.watermark);
    expect(!seen.again.ok && seen.again.error.code).toBe('conflict');
    expect(seen.row.ok && seen.row.value).toMatchObject({
      status: 'reverted',
      watermark: seen.watermark,
    });
    expect(seen.revisions.ok && seen.revisions.value).toHaveLength(1);
    expect(seen.visible.ok && seen.visible.value).toBeNull();
  });

  it('round-trips the effective classification of a unit through publish and revert', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'changesets');
      const unit = await seedUnit(tx, workspaceId, { classification: 'internal' });
      const source = await seedSource(tx, workspaceId, 'confidential');
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await resetRole(tx);
      const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: id });
      await seedEvidence(tx, revisionId, source.id);
      await asReview(tx);
      const effective = async (): Promise<string | undefined> => {
        const result = await sql<{ effective_classification: string }>`
          SELECT effective_classification FROM brain.knowledge_unit WHERE id = ${unit.id}::uuid
        `.execute(txOf(tx));
        return result.rows[0]?.effective_classification;
      };
      const before = await effective();
      await publishPassed(tx, id);
      await changesets.syncUnitState(tx, [unit.id]);
      const published = await effective();
      await changesets.markReverted(tx, id, AT);
      await changesets.syncUnitState(tx, [unit.id]);
      const reverted = await effective();
      return { before, published, reverted };
    });
    expect(seen).toEqual({ before: 'internal', published: 'confidential', reverted: 'internal' });
  });

  it('never moves the mirror position backwards and lists what is still to mirror', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const first = await stage(tx);
      const second = await stage(tx);
      const firstMark = await publishPassed(tx, first);
      const secondMark = await publishPassed(tx, second);
      await changesets.markReverted(tx, first, AT);
      const base = await changesets.writtenWatermark(tx);
      const backlog = await changesets.mirrorBacklog(tx, { limit: 50 });
      await changesets.setWrittenWatermark(tx, secondMark);
      const advanced = await changesets.writtenWatermark(tx);
      await changesets.setWrittenWatermark(tx, firstMark);
      const afterLower = await changesets.writtenWatermark(tx);
      const current = await changesets.currentWatermark(tx);
      return { first, second, firstMark, secondMark, base, backlog, advanced, afterLower, current };
    });
    expect(
      seen.backlog.ok &&
        seen.backlog.value
          .filter((entry) => entry.changesetId === seen.first)
          .map((entry) => entry.kind),
    ).toEqual(['publish', 'revert']);
    expect(
      seen.backlog.ok &&
        seen.backlog.value.some(
          (entry) => entry.changesetId === seen.second && entry.kind === 'publish',
        ),
    ).toBe(true);
    const marks = seen.backlog.ok ? seen.backlog.value.map((entry) => entry.watermark) : [];
    expect([...marks].sort((a, b) => a - b)).toEqual(marks);
    expect(seen.advanced).toEqual({ ok: true, value: seen.secondMark });
    expect(seen.afterLower).toEqual({ ok: true, value: seen.secondMark });
    expect(seen.current.ok && seen.current.value).toBeGreaterThanOrEqual(seen.secondMark);
  });

  it('refuses to publish a safety-blocked changeset even with an override', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await gate(tx, id, 'safety_block');
      await changesets.lockPublishOrder(tx);
      const refused = await changesets.publish(tx, id, 'blocked', {
        at: AT,
        overrideReason: 'ship it anyway',
        overrideApprovalId: nextId(),
      });
      return { refused, row: await changesets.get(tx, id) };
    });
    expect(!seen.refused.ok && seen.refused.error.code).toBe('invariant_violated');
    expect(seen.row.ok && seen.row.value?.status).toBe('blocked');
  });

  it('publishes a quality-blocked changeset only with an override reason and an approval', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const approval = await sql<{ id: string }>`
        INSERT INTO public.approval (action, payload_hash, preview, expires_at)
        VALUES ('changeset.override_quality', ${`sha256:${'9'.repeat(64)}`}, '{}'::jsonb, now() + interval '1 day')
        RETURNING id
      `.execute(txOf(tx));
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await gate(tx, id, 'quality_block');
      await changesets.lockPublishOrder(tx);
      const bare = await changesets.publish(tx, id, 'blocked', { at: AT });
      const noApproval = await changesets.publish(tx, id, 'blocked', {
        at: AT,
        overrideReason: 'accepted risk',
      });
      const wrongSource = await changesets.publish(tx, id, 'staged', { at: AT });
      const overridden = await changesets.publish(tx, id, 'blocked', {
        at: AT,
        overrideReason: 'accepted risk',
        overrideApprovalId: approval.rows[0]?.id ?? '',
      });
      return { bare, noApproval, wrongSource, overridden, row: await changesets.get(tx, id) };
    });
    expect(!seen.bare.ok && seen.bare.error.code).toBe('invariant_violated');
    expect(!seen.noApproval.ok && seen.noApproval.error.code).toBe('invariant_violated');
    expect(!seen.wrongSource.ok && seen.wrongSource.error.code).toBe('conflict');
    expect(seen.overridden.ok).toBe(true);
    expect(seen.row.ok && seen.row.value?.status).toBe('published');
  });

  it('refuses to publish before the gate has recorded a verdict', async () => {
    const result = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await changesets.lockPublishOrder(tx);
      return changesets.publish(tx, id, 'staged', { at: AT });
    });
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('throws when publish or revert runs in a transaction that did not take the publish-order lock', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await gate(tx, id, 'pass');
      const publish = changesets.publish(tx, id, 'staged', { at: AT }).then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
      );
      const revert = changesets.markReverted(tx, id, AT).then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
      );
      return { publish: await publish, revert: await revert };
    });
    expect(outcome.publish).toContain('lockPublishOrder');
    expect(outcome.revert).toContain('lockPublishOrder');
  });

  it('hands the gate lease to one claimer at a time and lets only the holder renew or record', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      const first = await changesets.claimGate(tx, id, { until: FUTURE, now: AT });
      const second = await changesets.claimGate(tx, id, { until: FUTURE, now: AT });
      const token = first.ok && first.value !== null ? first.value.token : nextId();
      const renewed = await changesets.renewGate(tx, id, { token, until: FUTURE, now: AT });
      const stranger = await changesets.renewGate(tx, id, {
        token: nextId(),
        until: FUTURE,
        now: AT,
      });
      const wrongRecord = await changesets.recordGate(tx, id, {
        token: nextId(),
        gateRunId: nextId(),
        verdict: 'pass',
        jevMinConf: null,
      });
      const expiredClaim = await changesets.claimGate(tx, id, {
        until: FUTURE,
        now: '3000-01-01T00:00:00.000Z',
      });
      return { first, second, renewed, stranger, wrongRecord, expiredClaim };
    });
    expect(seen.first.ok && seen.first.value?.token).toBeTruthy();
    expect(seen.second.ok && seen.second.value).toBeNull();
    expect(seen.renewed.ok && seen.renewed.value).toBe(true);
    expect(seen.stranger.ok && seen.stranger.value).toBe(false);
    expect(!seen.wrongRecord.ok && seen.wrongRecord.error.code).toBe('conflict');
    expect(seen.expiredClaim.ok && seen.expiredClaim.value).not.toBeNull();
  });

  it('lists pending changesets oldest first and skips leased, errored and decided ones', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const open = await stage(tx);
      const leased = await stage(tx);
      const withdrawn = await stage(tx);
      const moved = await stage(tx);
      const retryable = await stage(tx);
      const blocked = await stage(tx);
      await changesets.claimGate(tx, leased, { until: FUTURE, now: AT });
      await changesets.recordPublishError(tx, withdrawn, 'support_withdrawn');
      await changesets.recordPublishError(tx, moved, 'base_revision_changed');
      await changesets.recordPublishError(tx, retryable, 'unavailable');
      await gate(tx, blocked, 'quality_block');
      const listed = await changesets.listPendingPublish(tx, 1000);
      const cleared = await changesets.recordPublishError(tx, withdrawn, null);
      const after = await changesets.listPendingPublish(tx, 1000);
      const missing = await changesets.recordPublishError(tx, nextId(), 'x');
      return {
        open,
        leased,
        withdrawn,
        moved,
        retryable,
        blocked,
        listed,
        cleared,
        after,
        missing,
      };
    });
    const ids = seen.listed.ok ? seen.listed.value : [];
    expect(ids).toEqual(expect.arrayContaining([seen.open, seen.retryable]));
    for (const excluded of [seen.leased, seen.withdrawn, seen.moved, seen.blocked]) {
      expect(ids).not.toContain(excluded);
    }
    expect(seen.after.ok && seen.after.value).toContain(seen.withdrawn);
    expect(!seen.missing.ok && seen.missing.error.code).toBe('not_found');
  });

  it('abandons a staged changeset once and refuses a second decision', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      const first = await changesets.abandon(tx, id, {
        at: AT,
        reason: 'superseded by a newer batch',
      });
      const second = await changesets.abandon(tx, id, { at: AT, reason: 'again' });
      const missing = await changesets.abandon(tx, nextId(), { at: AT, reason: 'none' });
      return {
        first,
        second,
        missing,
        row: await changesets.get(tx, id),
        pending: await changesets.listPendingPublish(tx, 1000),
        id,
      };
    });
    expect(seen.first.ok).toBe(true);
    expect(!seen.second.ok && seen.second.error.code).toBe('conflict');
    expect(!seen.missing.ok && seen.missing.error.code).toBe('not_found');
    expect(seen.row.ok && seen.row.value?.status).toBe('abandoned');
    expect(seen.pending.ok && seen.pending.value).not.toContain(seen.id);
  });

  it('reports the proposal operations staged in a changeset', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'changesets');
      const proposalIds: string[] = [];
      for (const op of ['ADD', 'SUPERSEDE'] as const) {
        const row = await sql<{ id: string }>`
          INSERT INTO work.proposal (workspace_id, kind, target_ref, payload, rationale, evidence, produced_by, op, payload_hash)
          VALUES (${workspaceId}::uuid, 'ku_create', 'unit/key', '{}'::jsonb, 'why', '[]'::jsonb, 'tester', ${op}, ${`sha256:${'7'.repeat(64)}`})
          RETURNING id
        `.execute(txOf(tx));
        proposalIds.push(row.rows[0]?.id ?? '');
      }
      await setLocalRole(tx, 'review');
      const id = await stage(tx, proposalIds);
      return {
        ops: await changesets.proposalOps(tx, id),
        missing: await changesets.proposalOps(tx, nextId()),
      };
    });
    expect(seen.ops.ok && [...seen.ops.value].sort()).toEqual(['ADD', 'SUPERSEDE']);
    expect(seen.missing.ok && seen.missing.value).toEqual([]);
  });

  it('finds machine revisions that have no live non-synthetic evidence', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'changesets');
      const supported = await seedUnit(tx, workspaceId);
      const bare = await seedUnit(tx, workspaceId);
      const synthetic = await seedUnit(tx, workspaceId);
      const human = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'review');
      const id = await stage(tx);
      await resetRole(tx);
      const supportedRevision = await seedRevision(tx, supported.id, 1, {
        changesetId: id,
        origin: 'machine',
      });
      const bareRevision = await seedRevision(tx, bare.id, 1, {
        changesetId: id,
        origin: 'machine',
      });
      const syntheticRevision = await seedRevision(tx, synthetic.id, 1, {
        changesetId: id,
        origin: 'machine',
      });
      await seedRevision(tx, human.id, 1, { changesetId: id, origin: 'human' });
      await seedEvidence(
        tx,
        supportedRevision,
        (await seedSource(tx, workspaceId, 'internal', { authorityClass: 'code' })).id,
      );
      await seedEvidence(
        tx,
        syntheticRevision,
        (await seedSource(tx, workspaceId, 'internal', { authorityClass: 'synthetic' })).id,
      );
      await asReview(tx);
      return {
        bareRevision,
        syntheticRevision,
        result: await changesets.revisionsWithoutLiveSupport(tx, id),
      };
    });
    expect(seen.result.ok && [...seen.result.value].sort()).toEqual(
      [seen.bareRevision, seen.syntheticRevision].sort(),
    );
  });

  it('finds later published changesets that touch the same unit', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'changesets');
      const shared = await seedUnit(tx, workspaceId);
      const other = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'review');
      const first = await stage(tx);
      const second = await stage(tx);
      const third = await stage(tx);
      await resetRole(tx);
      await seedRevision(tx, shared.id, 1, { changesetId: first });
      await seedRevision(tx, shared.id, 2, { changesetId: second });
      await seedRevision(tx, other.id, 1, { changesetId: third });
      await asReview(tx);
      await publishPassed(tx, first);
      await publishPassed(tx, second);
      await publishPassed(tx, third);
      return {
        second,
        later: await changesets.laterPublishedChangesetTouching(tx, first),
        none: await changesets.laterPublishedChangesetTouching(tx, third),
      };
    });
    expect(seen.later.ok && seen.later.value).toEqual([seen.second]);
    expect(seen.none.ok && seen.none.value).toEqual([]);
  });

  it('reads the latest visible revision of one unit through the revision indexes among ten thousand units', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'changesets');
      await seedBulkUnits(tx, workspaceId, 10_000);
      const target = await sql<{ id: string }>`
        SELECT id FROM brain.knowledge_unit WHERE workspace_id = ${workspaceId}::uuid LIMIT 1
      `.execute(txOf(tx));
      const unitId = target.rows[0]?.id ?? '';
      await setLocalRole(tx, 'read');
      const plan = planNodes(
        await explain(
          tx,
          sql`
            SELECT r.id
            FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[${unitId}]::uuid[]) r
            ORDER BY r.rev DESC
            LIMIT 1
          `,
        ),
      );
      return { plan, latest: await changesets.latestVisibleRevisionId(tx, unitId) };
    });
    expect(
      seen.plan.some((node) => node.type === 'Seq Scan' && node.relation === 'ku_revision'),
    ).toBe(false);
    expect(seen.latest.ok && seen.latest.value).not.toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgChangesetsRepository concurrent publishes', () => {
  const changesets = new PgChangesetsRepository();
  const handles: ReturnType<typeof createDatabase>[] = [];

  function connect(): ReturnType<typeof createDatabase> {
    const url = ownerTestDatabaseUrl();
    if (url === undefined) {
      throw new Error('owner database url is not configured');
    }
    const handle = createDatabase({ connectionString: url });
    handles.push(handle);
    return handle;
  }

  afterAll(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
  });

  it('gives the watermarks in commit order when two publishes compete for the order lock', async () => {
    const setup = connect();
    const ids = [nextId(), nextId()];
    await new PgUnitOfWork(setup.db).run(async (tx) => {
      await setLocalRole(tx, 'review');
      for (const id of ids) {
        await changesets.createStaged(tx, {
          id,
          batchHash: batchHash(),
          proposalIds: [nextId()],
          stagedAt: AT,
          stagedBy: 'tester',
        });
        const claimed = await changesets.claimGate(tx, id, { until: FUTURE, now: PAST });
        if (!claimed.ok || claimed.value === null) {
          throw new Error('gate was not claimed');
        }
        await changesets.recordGate(tx, id, {
          token: claimed.value.token,
          gateRunId: nextId(),
          verdict: 'pass',
          jevMinConf: null,
        });
      }
    });
    try {
      const locked = createGate();
      const release = createGate();
      const first = new PgUnitOfWork(connect().db).run(async (tx) => {
        await setLocalRole(tx, 'review');
        await changesets.lockPublishOrder(tx);
        const published = await changesets.publish(tx, ids[0] ?? '', 'staged', { at: AT });
        locked.open();
        await release.passed;
        return published;
      });
      await locked.passed;
      const second = new PgUnitOfWork(connect().db).run(async (tx) => {
        await setLocalRole(tx, 'review');
        await changesets.lockPublishOrder(tx);
        return changesets.publish(tx, ids[1] ?? '', 'staged', { at: AT });
      });
      expect(await settlesWithin(second, 300)).toBe(false);
      release.open();
      const [one, two] = await Promise.all([first, second]);
      expect(one.ok && two.ok).toBe(true);
      expect(one.ok && two.ok && two.value.watermark > one.value.watermark).toBe(true);
    } finally {
      await setup.db.transaction().execute(async (trx) => {
        await sql`DELETE FROM brain.changeset WHERE id = ANY (${ids}::uuid[])`.execute(trx);
      });
    }
  });
});
