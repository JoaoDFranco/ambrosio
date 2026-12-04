// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { DreamRunRow, StageCheckpoint } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { PgContestRecheckReader, PgDreamCheckpointsRepository } from './dream-checkpoints-repo.js';
import {
  seedChangeset,
  seedEvidence,
  seedRevision,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const NOW = '2026-06-01T10:00:00.000Z';
const LATER = '2026-06-01T10:05:00.000Z';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const STAGES = [1, 2, 3, 4, 5, 6, 7] as const;

function leaseInput(workspaceId: string, holder: string, overrides: Record<string, unknown> = {}) {
  return {
    workspaceId,
    holder,
    mode: 'manual' as const,
    scope: null,
    stagesPlanned: STAGES,
    resumeRunId: null,
    ttlMs: 600_000,
    now: NOW,
    ...overrides,
  };
}

function checkpointOf(run: DreamRunRow, overrides: Partial<StageCheckpoint> = {}): StageCheckpoint {
  return {
    runId: run.id,
    stage: 1,
    batchIndex: 0,
    lastSourceId: null,
    stageOutputHash: `sha256:${'a'.repeat(64)}`,
    leaseEpoch: run.leaseEpoch,
    ...overrides,
  };
}

describe('PgDreamCheckpointsRepository argument checks', () => {
  const runs = new PgDreamCheckpointsRepository();

  it('refuses a lease without planned stages', async () => {
    const result = await runs.acquireLease(
      NO_TX,
      leaseInput(randomUUID(), 'host', { stagesPlanned: [] }),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a checkpoint with a negative batch index', async () => {
    const result = await runs.commitCheckpoint(NO_TX, {
      runId: randomUUID(),
      stage: 1,
      batchIndex: -1,
      lastSourceId: null,
      stageOutputHash: 'sha256:x',
      leaseEpoch: 1,
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgDreamCheckpointsRepository', () => {
  const runs = new PgDreamCheckpointsRepository();

  it('opens a run with the first epoch and refuses a second holder while the lease is live', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      const first = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-a'));
      const blocked = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-b'));
      const expired = await runs.acquireLease(
        tx,
        leaseInput(workspaceId, 'host-b', { now: '2026-06-02T10:00:00.000Z' }),
      );
      return { first, blocked, expired };
    });
    expect(outcome.first.ok && outcome.first.value?.leaseEpoch).toBe(1);
    expect(outcome.first.ok && outcome.first.value?.status).toBe('running');
    expect(outcome.first.ok && outcome.first.value?.stagesPlanned).toEqual([...STAGES]);
    expect(outcome.blocked.ok && outcome.blocked.value).toBeNull();
    expect(outcome.expired.ok && outcome.expired.value?.leaseEpoch).toBe(2);
    expect(outcome.expired.ok && outcome.expired.value?.leaseHolder).toBe('host-b');
  });

  it('rejects a checkpoint from a holder whose epoch was replaced', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      const first = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-a'));
      if (!first.ok || first.value === null) {
        throw new Error('lease failed');
      }
      const resumed = await runs.acquireLease(
        tx,
        leaseInput(workspaceId, 'host-b', {
          resumeRunId: first.value.id,
          now: '2026-06-02T10:00:00.000Z',
        }),
      );
      const stale = await runs.commitCheckpoint(tx, checkpointOf(first.value));
      const current =
        resumed.ok && resumed.value !== null
          ? await runs.commitCheckpoint(tx, checkpointOf(resumed.value))
          : null;
      return { stale, current, resumed };
    });
    expect(!outcome.stale.ok && outcome.stale.error.details?.['reason']).toBe('stale_lease');
    expect(outcome.current?.ok).toBe(true);
    expect(outcome.resumed.ok && outcome.resumed.value?.leaseEpoch).toBe(2);
  });

  it('resumes after batch two of five at the next batch of the same stage', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      const opened = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-a'));
      if (!opened.ok || opened.value === null) {
        throw new Error('lease failed');
      }
      const before = await runs.latestCheckpoint(tx, opened.value.id);
      const sources = [randomUUID(), randomUUID(), randomUUID()];
      for (const [batchIndex, lastSourceId] of sources.entries()) {
        await runs.commitCheckpoint(
          tx,
          checkpointOf(opened.value, { stage: 2, batchIndex, lastSourceId }),
        );
      }
      const latest = await runs.latestCheckpoint(tx, opened.value.id);
      const run = await runs.get(tx, opened.value.id);
      return { before, latest, run, sources };
    });
    expect(outcome.before.ok && outcome.before.value).toBeNull();
    expect(outcome.latest.ok && outcome.latest.value?.stage).toBe(2);
    expect(outcome.latest.ok && outcome.latest.value?.batchIndex).toBe(2);
    expect(outcome.latest.ok && outcome.latest.value?.lastSourceId).toBe(outcome.sources[2]);
    expect(outcome.run.ok && outcome.run.value?.stage).toBe(2);
  });

  it('renews only for the holder that owns the current epoch and records active time', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      const opened = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-a'));
      if (!opened.ok || opened.value === null) {
        throw new Error('lease failed');
      }
      const base = {
        runId: opened.value.id,
        epoch: opened.value.leaseEpoch,
        ttlMs: 600_000,
        now: LATER,
      };
      const renewed = await runs.renewLease(tx, { ...base, holder: 'host-a', activeMs: 1200 });
      const foreign = await runs.renewLease(tx, { ...base, holder: 'host-b', activeMs: 1300 });
      const wrongEpoch = await runs.renewLease(tx, {
        ...base,
        epoch: 9,
        holder: 'host-a',
        activeMs: 1400,
      });
      const run = await runs.get(tx, opened.value.id);
      return { renewed, foreign, wrongEpoch, run };
    });
    expect(outcome.renewed.ok && outcome.renewed.value).toBe(true);
    expect(outcome.foreign.ok && outcome.foreign.value).toBe(false);
    expect(outcome.wrongEpoch.ok && outcome.wrongEpoch.value).toBe(false);
    expect(outcome.run.ok && outcome.run.value?.activeMs).toBe(1200);
  });

  it('keeps a budget-stopped run distinct from a paused one and fences status changes', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      const opened = await runs.acquireLease(tx, leaseInput(workspaceId, 'host-a'));
      if (!opened.ok || opened.value === null) {
        throw new Error('lease failed');
      }
      const run = opened.value;
      await runs.setStatus(tx, { runId: run.id, epoch: run.leaseEpoch, status: 'budget_stopped' });
      const stopped = await runs.get(tx, run.id);
      await runs.setStatus(tx, { runId: run.id, epoch: run.leaseEpoch, status: 'paused' });
      const paused = await runs.get(tx, run.id);
      const stale = await runs.setStatus(tx, { runId: run.id, epoch: 99, status: 'completed' });
      const listed = await runs.list(tx, workspaceId, 10);
      return { stopped, paused, stale, listed };
    });
    expect(outcome.stopped.ok && outcome.stopped.value?.status).toBe('budget_stopped');
    expect(outcome.paused.ok && outcome.paused.value?.status).toBe('paused');
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(outcome.listed.ok && outcome.listed.value).toHaveLength(1);
  });

  it('cannot write brain tables from the dream pool', async () => {
    const code = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'dream');
      await setLocalRole(tx, 'dream');
      try {
        await sql`
          INSERT INTO brain.knowledge_unit (
            workspace_id, key, flavour, status, confidence, classification, half_life, scope,
            effective_classification
          ) VALUES (
            ${workspaceId}::uuid, 'dream/forbidden', 'fact', 'accepted', 'inferred', 'internal',
            'medium', '{"domains":[],"concepts":[],"repos":[]}'::jsonb, 'internal'
          )
        `.execute(txOf(tx));
        return 'allowed';
      } catch (error) {
        return (error as { code?: string }).code ?? 'unknown';
      }
    });
    expect(code).toBe('42501');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgContestRecheckReader', () => {
  const reader = new PgContestRecheckReader();

  async function seedContestedUnit(tx: Tx, status: string) {
    const workspaceId = await seedWorkspace(tx, 'recheck');
    const unit = await seedUnit(tx, workspaceId);
    const changeset = await seedChangeset(tx);
    const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: changeset.id });
    const source = await seedSource(tx, workspaceId);
    await seedEvidence(tx, revisionId, source.id);
    await sql`
      INSERT INTO work.pending_contest (unit_id, challenger, observations, status)
      VALUES (${unit.id}::uuid, '{"proposalId":"p"}'::jsonb, '[{"originKey":"doc:x"}]'::jsonb, ${status})
    `.execute(txOf(tx));
    return { unit, revisionId };
  }

  it('lists a pending contest and skips a resolved one', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const pending = await seedContestedUnit(tx, 'pending');
      const resolved = await seedContestedUnit(tx, 'resolved');
      await setLocalRole(tx, 'dream');
      const found = await reader.pendingFor(tx, [pending.unit.id, resolved.unit.id, 'not-a-uuid']);
      return { found, pending, resolved };
    });
    expect(outcome.found.ok && outcome.found.value.map((ref) => ref.incumbentUnitId)).toEqual([
      outcome.pending.unit.id,
    ]);
  });

  it('stops holding once the only supporting evidence is withdrawn', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const seeded = await seedContestedUnit(tx, 'pending');
      await setLocalRole(tx, 'dream');
      const holding = await reader.incumbentHolds(tx, seeded.unit.id);
      await sql`RESET ROLE`.execute(txOf(tx));
      await sql`
        UPDATE brain.ku_evidence SET withdrawn_at = now() WHERE revision_id = ${seeded.revisionId}::uuid
      `.execute(txOf(tx));
      await setLocalRole(tx, 'dream');
      const withdrawn = await reader.incumbentHolds(tx, seeded.unit.id);
      return { holding, withdrawn };
    });
    expect(outcome.holding.ok && outcome.holding.value).toBe(true);
    expect(outcome.withdrawn.ok && outcome.withdrawn.value).toBe(false);
  });

  it('does not count evidence from a synthetic source', async () => {
    const holds = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'recheck');
      const unit = await seedUnit(tx, workspaceId);
      const changeset = await seedChangeset(tx);
      const revisionId = await seedRevision(tx, unit.id, 1, { changesetId: changeset.id });
      const source = await seedSource(tx, workspaceId, 'internal', { authorityClass: 'synthetic' });
      await seedEvidence(tx, revisionId, source.id);
      await setLocalRole(tx, 'dream');
      const result = await reader.incumbentHolds(tx, unit.id);
      return result.ok && result.value;
    });
    expect(holds).toBe(false);
  });
});
