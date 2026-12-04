// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { RunNote, StoredRun, StoredRunStep, WorkItem } from '@ambrosio/app-work';
import type { ContextManifestV2 } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import { PgWorkItemRepository } from './work-items.js';
import { PgBranchLockRepository, PgRunRepository } from './work-runs.js';

const configured = process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined;
const SHA = `sha256:${'c'.repeat(64)}`;
const PLAN_HASH = `sha256:${'e'.repeat(64)}`;

type Gate = Parameters<PgRunRepository['insertGate']>[1];

async function seedItem(tx: Tx): Promise<WorkItem> {
  const id = randomUUID();
  const item: WorkItem = {
    id,
    workspaceId: randomUUID(),
    source: 'ticket',
    origin: 'imported',
    importedVia: 'key',
    ticketProvider: 'tracker',
    externalKey: `KEY-${id.slice(0, 8)}`,
    title: 'Refund flow',
    status: 'planned',
    intakeSubstate: null,
    intakeReturnedFromWaiting: false,
    repo: 'payments',
    priority: null,
    readiness: null,
    profileKey: null,
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
  };
  await new PgWorkItemRepository().save(tx, item);
  return item;
}

async function seedPlan(tx: Tx, item: WorkItem, status: string): Promise<string> {
  const intake = await sql<{ id: string }>`
    INSERT INTO public.intake_run (work_item_id, origin, depth, status, spent)
    VALUES (${item.id}::uuid, 'studio', 'standard', 'gathering', '{}'::jsonb)
    RETURNING id
  `.execute(txOf(tx));
  const approved = status === 'approved';
  const plan = await sql<{ id: string }>`
    INSERT INTO public.orchestration_plan (
      work_item_id, intake_run_id, dossier_hash, plan_json, plan_hash, status, approved_by_token,
      approved_at
    ) VALUES (
      ${item.id}::uuid, ${intake.rows[0]?.id ?? ''}::uuid, ${SHA}, '{}'::jsonb, ${PLAN_HASH},
      ${status}, ${approved ? randomUUID() : null}::uuid, ${approved ? new Date() : null}
    )
    RETURNING id
  `.execute(txOf(tx));
  return plan.rows[0]?.id ?? '';
}

function step(runId: string, overrides: Partial<StoredRunStep> = {}): StoredRunStep {
  return {
    id: randomUUID(),
    runId,
    name: 'implement',
    kind: 'agent',
    status: 'queued',
    blueprintKey: 'implementer',
    blueprintVersion: '1.2.0',
    blueprintHash: SHA,
    resolvedMode: 'agent',
    action: null,
    readOnly: true,
    version: 1,
    role: 'writer',
    harness: 'claude-code',
    compiledHash: SHA,
    bundleContentHash: null,
    policyBundleHash: SHA,
    brainWatermark: null,
    errorCode: null,
    errorMessage: null,
    usage: { turns: 0, inputTokens: 0, outputTokens: 0 },
    artifacts: [],
    ...overrides,
  };
}

function run(item: WorkItem, overrides: Partial<StoredRun> = {}): StoredRun {
  const id = overrides.id ?? randomUUID();
  const steps = overrides.steps ?? [
    step(id, { name: 'implement' }),
    step(id, {
      name: 'review',
      kind: 'gate',
      blueprintKey: null,
      blueprintVersion: null,
      blueprintHash: null,
      harness: null,
      resolvedMode: null,
      role: 'manual',
    }),
    step(id, { name: 'verify', status: 'queued' }),
  ];
  return {
    id,
    workItemId: item.id,
    workflowKey: 'feature-task',
    workflowVersion: '1.0.0',
    planId: null,
    planHash: null,
    status: 'queued',
    runner: 'claude-code',
    stepOrder: steps.map((entry) => entry.id),
    workspaceId: item.workspaceId,
    ticketKey: item.externalKey ?? '',
    title: item.title,
    repo: item.repo,
    codeRoot: '/work/payments',
    worktreePath: null,
    branch: null,
    harness: 'claude-code',
    timeoutSec: 600,
    pinnedWatermark: null,
    runDir: null,
    steps,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function manifest(stepId: string, workItemId: string): ContextManifestV2 {
  return {
    stepId,
    workItemId,
    budgetTokens: 4000,
    usedTokens: 120,
    maxUnits: 10,
    changesetWatermark: 12,
    asOf: '2026-06-01T10:00:00.000Z',
    baseCommit: null,
    federatedBrainsMounted: [],
    subQueries: [],
    coverage: { ratio: 1, matchedConcepts: [], missingConcepts: [] },
    changesSinceLastRun: [],
    items: [{ type: 'policy', ref: 'policy:1', reason: 'always', tokens: 20, flags: [] }],
    exclusions: { restricted: 0 },
    hash: SHA,
  };
}

async function insertOk(tx: Tx, runs: PgRunRepository, row: StoredRun): Promise<StoredRun> {
  const inserted = await runs.insert(tx, row);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return row;
}

describe.skipIf(!configured)('PgRunRepository', () => {
  const runs = new PgRunRepository();

  it('stores a run with its steps in order and finds it by id and by step id', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      const lastStep = row.steps[2]?.id ?? '';
      return {
        row,
        byId: await runs.get(tx, row.id),
        byStep: await runs.getByStepId(tx, lastStep),
        none: await runs.get(tx, randomUUID()),
      };
    });
    expect(outcome.byId.ok && outcome.byId.value).toEqual(outcome.row);
    expect(outcome.byStep.ok && outcome.byStep.value?.id).toBe(outcome.row.id);
    expect(outcome.none.ok && outcome.none.value).toBeNull();
  });

  it('lists runs by work item and by status', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const queued = await insertOk(tx, runs, run(item));
      const running = await insertOk(tx, runs, run(item, { status: 'running' }));
      await insertOk(tx, runs, run(await seedItem(tx)));
      return {
        queued,
        running,
        all: await runs.list(tx, { workItemId: item.id }),
        active: await runs.list(tx, { workItemId: item.id, statuses: ['running'] }),
      };
    });
    expect(outcome.all.ok && outcome.all.value.map((row) => row.id).sort()).toEqual(
      [outcome.queued.id, outcome.running.id].sort(),
    );
    expect(outcome.active.ok && outcome.active.value.map((row) => row.id)).toEqual([
      outcome.running.id,
    ]);
  });

  it('starts a run from an approved plan that carries the matching hash', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const planId = await seedPlan(tx, item, 'approved');
      const row = run(item, { planId, planHash: PLAN_HASH });
      return { row, inserted: await runs.insert(tx, row), found: await runs.get(tx, row.id) };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.row);
  });

  it('refuses a run for a plan that is not approved', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const planId = await seedPlan(tx, item, 'proposed');
      return runs.insert(tx, run(item, { planId, planHash: PLAN_HASH }));
    });
    expect(!outcome.ok && outcome.error.code).toBe('precondition_failed');
  });

  it('refuses a run whose plan hash does not match the approved plan', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const planId = await seedPlan(tx, item, 'approved');
      const row = run(item, { planId, planHash: `sha256:${'0'.repeat(64)}` });
      return { inserted: await runs.insert(tx, row), stored: await runs.get(tx, row.id) };
    });
    expect(!outcome.inserted.ok && outcome.inserted.error.code).toBe('precondition_failed');
    expect(outcome.stored.ok && outcome.stored.value).toBeNull();
  });

  it('refuses a run without a plan that holds a writing agent step or a plan hash', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const runId = randomUUID();
      const writing = run(item, {
        id: runId,
        steps: [step(runId, { readOnly: false })],
      });
      const hashed = run(item, { planHash: SHA });
      return {
        writing: await runs.insert(tx, writing),
        hashed: await runs.insert(tx, hashed),
        readOnly: await runs.insert(tx, run(item)),
      };
    });
    expect(!outcome.writing.ok && outcome.writing.error.code).toBe('precondition_failed');
    expect(!outcome.hashed.ok && outcome.hashed.error.code).toBe('precondition_failed');
    expect(outcome.readOnly.ok).toBe(true);
  });

  it('refuses an agent step that does not pin a blueprint hash', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const id = randomUUID();
      const unpinned = step(id, { blueprintHash: null });
      const inserted = await runs.insert(tx, run(item, { id, steps: [unpinned] }));
      return { inserted, stored: await runs.get(tx, id) };
    });
    expect(!outcome.inserted.ok && outcome.inserted.error.code).toBe('validation_failed');
    expect(outcome.stored.ok && outcome.stored.value).toBeNull();
  });

  it('updates a run and a step only from the version the caller read', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      const nextRun = {
        ...row,
        status: 'running' as const,
        branch: 'feature/refund',
        version: 2,
        updatedAt: '2026-06-01T11:00:00.000Z',
      };
      const first = row.steps[0] as StoredRunStep;
      const nextStep = { ...first, status: 'running' as const, brainWatermark: 12, version: 2 };
      const runUpdated = await runs.updateRun(tx, nextRun, 1);
      const stepUpdated = await runs.updateStep(tx, nextStep, 1);
      const stored = await runs.get(tx, row.id);
      const staleStep = await runs.updateStep(tx, { ...nextStep, version: 3 }, 1);
      const staleRun = await runs.updateRun(tx, { ...nextRun, version: 3 }, 1);
      return { nextRun, nextStep, runUpdated, stepUpdated, stored, staleStep, staleRun };
    });
    expect(outcome.runUpdated.ok && outcome.stepUpdated.ok).toBe(true);
    expect(outcome.stored.ok && outcome.stored.value?.status).toBe('running');
    expect(outcome.stored.ok && outcome.stored.value?.branch).toBe('feature/refund');
    expect(outcome.stored.ok && outcome.stored.value?.steps[0]).toEqual(outcome.nextStep);
    expect(!outcome.staleStep.ok && outcome.staleStep.error.code).toBe('conflict');
    expect(!outcome.staleRun.ok && outcome.staleRun.error.code).toBe('conflict');
  });

  it('pins the watermark once and keeps the first value', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      return {
        first: await runs.pinWatermark(tx, row.id, 12),
        second: await runs.pinWatermark(tx, row.id, 99),
        stored: await runs.get(tx, row.id),
        missing: await runs.pinWatermark(tx, randomUUID(), 1),
      };
    });
    expect(outcome.first.ok && outcome.first.value).toBe(12);
    expect(outcome.second.ok && outcome.second.value).toBe(12);
    expect(outcome.stored.ok && outcome.stored.value?.pinnedWatermark).toBe(12);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('records a gate, decides it once and refuses a conflicting second decision', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      const gate: Gate = {
        id: randomUUID(),
        runId: row.id,
        stepId: row.steps[1]?.id ?? '',
        kind: 'plan_approval',
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        comment: null,
        approvalId: null,
        createdAt: new Date('2026-06-01T10:00:00.000Z'),
      };
      await runs.insertGate(tx, gate);
      const pending = await runs.getGate(tx, gate.id);
      const decided: Gate = {
        ...gate,
        status: 'approved',
        decidedBy: 'person.owner',
        decidedAt: new Date('2026-06-01T11:00:00.000Z'),
        comment: 'looks right',
        approvalId: randomUUID(),
      };
      const approved = await runs.updateGate(tx, decided);
      const stored = await runs.getGate(tx, gate.id);
      const flipped = await runs.updateGate(tx, {
        ...decided,
        status: 'rejected',
      });
      const replay = await runs.updateGate(tx, decided);
      const otherComment = await runs.updateGate(tx, { ...decided, comment: 'changed my mind' });
      const otherDecider = await runs.updateGate(tx, { ...decided, decidedBy: 'person.other' });
      return {
        gate,
        decided,
        pending,
        approved,
        stored,
        flipped,
        replay,
        otherComment,
        otherDecider,
      };
    });
    expect(outcome.replay.ok).toBe(true);
    expect(!outcome.otherComment.ok && outcome.otherComment.error.code).toBe('conflict');
    expect(!outcome.otherDecider.ok && outcome.otherDecider.error.code).toBe('conflict');
    expect(outcome.pending.ok && outcome.pending.value).toEqual(outcome.gate);
    expect(outcome.approved.ok).toBe(true);
    expect(outcome.stored.ok && outcome.stored.value).toEqual(outcome.decided);
    expect(!outcome.flipped.ok && outcome.flipped.error.code).toBe('conflict');
  });

  it('keeps instruction notes pending until a step consumes them', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      const base = {
        workspaceId: item.workspaceId,
        author: 'person.owner',
        createdAt: '2026-06-01T10:00:00.000Z',
        consumedByStepId: null,
      } as const;
      const onItem: RunNote = {
        ...base,
        id: randomUUID(),
        kind: 'instruction',
        text: 'Keep the diff small',
        anchor: { kind: 'work_item', workItemId: item.id },
      };
      const onRun: RunNote = {
        ...base,
        id: randomUUID(),
        kind: 'instruction',
        text: 'Skip the migration',
        createdAt: '2026-06-01T10:01:00.000Z',
        anchor: { kind: 'run', runId: row.id },
      };
      const finding: RunNote = {
        ...base,
        id: randomUUID(),
        kind: 'finding',
        text: 'Not an instruction',
        anchor: { kind: 'step', runId: row.id, stepId: row.steps[0]?.id ?? '' },
      };
      for (const note of [onItem, onRun, finding]) {
        await runs.insertNote(tx, note);
      }
      const pending = await runs.pendingInstructions(tx, row.id);
      await runs.markInstructionsConsumed(tx, [onItem.id], row.steps[0]?.id ?? '');
      const afterConsume = await runs.pendingInstructions(tx, row.id);
      return { onItem, onRun, pending, afterConsume };
    });
    expect(outcome.pending.ok && outcome.pending.value).toEqual([outcome.onItem, outcome.onRun]);
    expect(outcome.afterConsume.ok && outcome.afterConsume.value).toEqual([outcome.onRun]);
  });

  it('refuses a note anchored in another workspace', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      return runs.insertNote(tx, {
        id: randomUUID(),
        workspaceId: randomUUID(),
        kind: 'instruction',
        text: 'Wrong workspace',
        anchor: { kind: 'work_item', workItemId: item.id },
        author: 'person.owner',
        createdAt: '2026-06-01T10:00:00.000Z',
        consumedByStepId: null,
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('not_found');
  });

  it('writes one context manifest per step and reports policy hash and watermark parity', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const row = await insertOk(tx, runs, run(item));
      const writer = row.steps[0] as StoredRunStep;
      const verifier = row.steps[2] as StoredRunStep;
      const first = await runs.saveManifest(tx, {
        id: randomUUID(),
        runStepId: writer.id,
        manifestSha256: SHA,
        manifest: manifest(writer.id, item.id),
      });
      await runs.saveManifest(tx, {
        id: randomUUID(),
        runStepId: verifier.id,
        manifestSha256: SHA,
        manifest: manifest(verifier.id, item.id),
      });
      const parity = await runs.parityFor(tx, row.id);
      const linked = await sql<{ context_manifest_id: string | null }>`
        SELECT context_manifest_id FROM public.run_step WHERE id = ${writer.id}::uuid
      `.execute(txOf(tx));
      const second = await runs.saveManifest(tx, {
        id: randomUUID(),
        runStepId: writer.id,
        manifestSha256: SHA,
        manifest: manifest(writer.id, item.id),
      });
      return {
        writer,
        verifier,
        first,
        parity,
        linked: linked.rows[0]?.context_manifest_id,
        second,
      };
    });
    expect(outcome.first.ok).toBe(true);
    expect(outcome.linked).not.toBeNull();
    expect(outcome.parity.ok && outcome.parity.value).toEqual([
      { stepId: outcome.writer.id, policyBundleHash: SHA, brainWatermark: '12' },
      { stepId: outcome.verifier.id, policyBundleHash: SHA, brainWatermark: '12' },
    ]);
    expect(!outcome.second.ok && outcome.second.error.code).toBe('conflict');
  });
});

describe.skipIf(!configured)('PgBranchLockRepository', () => {
  const runs = new PgRunRepository();
  const locks = new PgBranchLockRepository();

  it('holds a branch for one run until it is released', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const holder = await insertOk(tx, runs, run(item));
      const rival = await insertOk(tx, runs, run(item));
      const lock = {
        repo: 'payments',
        branch: 'feature/refund',
        runId: holder.id,
        acquiredAt: new Date('2026-06-01T10:00:00.000Z'),
      };
      const acquired = await locks.acquire(tx, lock);
      const again = await locks.acquire(tx, lock);
      const held = await locks.holder(tx, 'feature/refund');
      const listed = await locks.listHeld(tx, holder.id);
      await locks.release(tx, 'feature/refund', rival.id);
      const stillHeld = await locks.holder(tx, 'feature/refund');
      await locks.release(tx, 'feature/refund', holder.id);
      const afterRelease = await locks.holder(tx, 'feature/refund');
      const taken = await locks.acquire(tx, { ...lock, runId: rival.id });
      const otherRepo = await locks.acquire(tx, { ...lock, repo: 'billing', runId: rival.id });
      return { lock, acquired, again, held, listed, stillHeld, afterRelease, taken, otherRepo };
    });
    expect(outcome.acquired.ok && outcome.again.ok).toBe(true);
    expect(outcome.held.ok && outcome.held.value).toEqual(outcome.lock);
    expect(outcome.listed.ok && outcome.listed.value).toEqual([outcome.lock]);
    expect(outcome.stillHeld.ok && outcome.stillHeld.value?.runId).toBe(outcome.lock.runId);
    expect(outcome.afterRelease.ok && outcome.afterRelease.value).toBeNull();
    expect(outcome.taken.ok).toBe(true);
    expect(outcome.otherRepo.ok).toBe(true);
  });

  it('refuses a second run on a branch that is still locked', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const item = await seedItem(tx);
      const holder = await insertOk(tx, runs, run(item));
      const rival = await insertOk(tx, runs, run(item));
      const lock = {
        repo: 'payments',
        branch: 'feature/refund',
        runId: holder.id,
        acquiredAt: new Date('2026-06-01T10:00:00.000Z'),
      };
      await locks.acquire(tx, lock);
      return locks.acquire(tx, { ...lock, runId: rival.id });
    });
    expect(!outcome.ok && outcome.error.code).toBe('conflict');
  });
});
