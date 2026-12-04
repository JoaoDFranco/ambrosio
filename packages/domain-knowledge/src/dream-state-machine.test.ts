// SPDX-License-Identifier: Apache-2.0
import { sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  DREAM_MICRO_BATCH,
  DREAM_STAGES,
  acquireLease,
  assertFencedCommit,
  batchSources,
  bootGuard,
  cloudWriteAllowed,
  executionModeOf,
  idleGate,
  modelCacheKey,
  nextResumePoint,
  planStages,
  stageOutputHash,
  transitionDreamRun,
  type DreamCheckpoint,
  type DreamRunV2,
} from './dream-state-machine';

const now = '2026-03-01T02:00:00.000Z';

function run(overrides: Partial<DreamRunV2> = {}): DreamRunV2 {
  return {
    id: 'run-1',
    mode: 'manual_full',
    leaseOwner: 'worker-a',
    leaseEpoch: 3,
    leaseExpires: '2026-03-01T03:00:00.000Z',
    currentStage: 1,
    status: 'running',
    stagesPlanned: [1, 2, 3, 4, 5, 6, 7],
    ...overrides,
  };
}

function checkpoint(overrides: Partial<DreamCheckpoint> = {}): DreamCheckpoint {
  return {
    stage: 3,
    lastSourceId: null,
    stageOutputHash: 'h',
    leaseEpoch: 3,
    batchIndex: 0,
    ...overrides,
  };
}

describe('planStages', () => {
  it('lists seven stages in order', () => {
    expect(DREAM_STAGES.map((stage) => stage.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('plans quick and wake catch-up runs with the idle stages deferred', () => {
    const quick = planStages('manual_quick');
    expect(quick.ok && quick.value).toEqual([1, 2, 7]);
    const wake = planStages('wake_catchup');
    expect(wake.ok && wake.value).toEqual([1, 2, 7, 3, 4, 5, 6]);
  });

  it('plans full and cloud runs across every stage', () => {
    for (const mode of ['manual_full', 'cloud_worker'] as const) {
      const planned = planStages(mode);
      expect(planned.ok && planned.value).toEqual([1, 2, 3, 4, 5, 6, 7]);
    }
  });

  it('plans one stage for a manual stage run and rejects a missing or invalid stage', () => {
    const single = planStages('manual_stage', 4);
    expect(single.ok && single.value).toEqual([4]);
    expect(planStages('manual_stage').ok).toBe(false);
    expect(planStages('manual_stage', 8).ok).toBe(false);
  });
});

describe('acquireLease', () => {
  const held = { owner: 'a', epoch: 4, expiresAt: '2026-03-01T02:30:00.000Z' };

  it('grants epoch one when no lease exists', () => {
    const result = acquireLease(null, { owner: 'a', now, ttlMs: 60_000 });
    expect(result.ok && result.value).toEqual({
      owner: 'a',
      epoch: 1,
      expiresAt: '2026-03-01T02:01:00.000Z',
    });
  });

  it('renews for the same owner while keeping the epoch', () => {
    const result = acquireLease(held, { owner: 'a', now, ttlMs: 60_000 });
    expect(result.ok && result.value.epoch).toBe(4);
  });

  it('refuses another owner while the lease is live', () => {
    const result = acquireLease(held, { owner: 'b', now, ttlMs: 60_000 });
    expect(!result.ok && result.error.code).toBe('conflict');
  });

  it('takes over an expired lease with the next epoch', () => {
    const result = acquireLease(
      { ...held, expiresAt: '2026-03-01T01:59:59.000Z' },
      { owner: 'b', now, ttlMs: 60_000 },
    );
    expect(result.ok && result.value.epoch).toBe(5);
    const atExpiry = acquireLease({ ...held, expiresAt: now }, { owner: 'b', now, ttlMs: 60_000 });
    expect(atExpiry.ok && atExpiry.value.epoch).toBe(5);
  });

  it('rejects an invalid ttl', () => {
    expect(acquireLease(null, { owner: 'a', now, ttlMs: 0 }).ok).toBe(false);
  });
});

describe('executionModeOf', () => {
  it('maps run modes to execution modes', () => {
    expect(executionModeOf('wake_catchup')).toBe('local_wake');
    expect(executionModeOf('manual_quick')).toBe('manual');
    expect(executionModeOf('manual_full')).toBe('manual');
    expect(executionModeOf('manual_stage')).toBe('manual');
    expect(executionModeOf('cloud_worker')).toBe('cloud_worker');
  });
});

describe('transitionDreamRun', () => {
  it('advances to the next planned stage and completes after the last', () => {
    const planned = run({ stagesPlanned: [1, 2, 7] });
    const second = transitionDreamRun(planned, { kind: 'stage_completed', stage: 1 });
    expect(second.ok && second.value.currentStage).toBe(2);
    const third = transitionDreamRun(run({ stagesPlanned: [1, 2, 7], currentStage: 2 }), {
      kind: 'stage_completed',
      stage: 2,
    });
    expect(third.ok && third.value.currentStage).toBe(7);
    const done = transitionDreamRun(run({ stagesPlanned: [1, 2, 7], currentStage: 7 }), {
      kind: 'stage_completed',
      stage: 7,
    });
    expect(done.ok && done.value.status).toBe('completed');
  });

  it('rejects completing a stage that is not current', () => {
    const result = transitionDreamRun(run(), { kind: 'stage_completed', stage: 4 });
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('rejects advancing when the current stage is not in the plan', () => {
    const offPlan = run({ stagesPlanned: [2, 3], currentStage: 1 });
    const result = transitionDreamRun(offPlan, { kind: 'stage_completed', stage: 1 });
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('pauses and resumes', () => {
    const paused = transitionDreamRun(run(), { kind: 'pause' });
    expect(paused.ok && paused.value.status).toBe('paused');
    if (!paused.ok) {
      return;
    }
    expect(transitionDreamRun(paused.value, { kind: 'pause' }).ok).toBe(false);
    expect(transitionDreamRun(paused.value, { kind: 'stage_completed', stage: 1 }).ok).toBe(false);
    const resumed = transitionDreamRun(paused.value, { kind: 'resume' });
    expect(resumed.ok && resumed.value.status).toBe('running');
    expect(transitionDreamRun(run(), { kind: 'resume' }).ok).toBe(false);
  });

  it('pauses a run that loses its lease and fails on request', () => {
    const lost = transitionDreamRun(run(), { kind: 'lease_lost' });
    expect(lost.ok && lost.value.status).toBe('paused');
    const failed = transitionDreamRun(run(), { kind: 'fail', reason: 'model unavailable' });
    expect(failed.ok && failed.value.status).toBe('failed');
  });

  it('treats completed and failed runs as terminal', () => {
    for (const status of ['completed', 'failed'] as const) {
      for (const event of [
        { kind: 'pause' },
        { kind: 'resume' },
        { kind: 'lease_lost' },
        { kind: 'fail', reason: 'x' },
        { kind: 'stage_completed', stage: 1 },
      ] as const) {
        const result = transitionDreamRun(run({ status }), event);
        expect(!result.ok && result.error.code).toBe('precondition_failed');
      }
    }
  });
});

describe('assertFencedCommit', () => {
  it('commits a checkpoint for the live epoch', () => {
    expect(assertFencedCommit(run(), checkpoint(), 3).ok).toBe(true);
  });

  it('rejects a stale epoch as a conflict', () => {
    const result = assertFencedCommit(run(), checkpoint({ leaseEpoch: 2 }), 3);
    expect(!result.ok && result.error.code).toBe('conflict');
  });

  it('rejects a stage that is not planned', () => {
    const result = assertFencedCommit(
      run({ stagesPlanned: [1, 2, 7] }),
      checkpoint({ stage: 3 }),
      3,
    );
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });
});

describe('resumable batches', () => {
  const sources = Array.from({ length: 50 }, (_, index) => `src-${String(index).padStart(3, '0')}`);

  it('sorts sources, skips the cursor and chunks by ten', () => {
    const batches = batchSources([...sources].reverse(), null);
    expect(batches).toHaveLength(5);
    expect(batches.every((batch) => batch.length === DREAM_MICRO_BATCH)).toBe(true);
    expect(batches[0]?.[0]).toBe('src-000');
    const after = batchSources(sources, 'src-024');
    expect(after[0]?.[0]).toBe('src-025');
    expect(after.flat()).toHaveLength(25);
  });

  it('reports the resume point after the latest committed batch', () => {
    expect(nextResumePoint([], 3)).toEqual({ afterSourceId: null, nextBatchIndex: 0 });
    const point = nextResumePoint(
      [
        checkpoint({ batchIndex: 0, lastSourceId: 'src-009' }),
        checkpoint({ batchIndex: 1, lastSourceId: 'src-019' }),
        checkpoint({ stage: 4, batchIndex: 7, lastSourceId: 'other' }),
      ],
      3,
    );
    expect(point).toEqual({ afterSourceId: 'src-019', nextBatchIndex: 2 });
  });

  it('resumes after a kill without reprocessing and reaches the uninterrupted hash', () => {
    const hashBatch = (batch: readonly string[]): string => sha256Hex(batch.join(','));
    const uninterrupted = batchSources(sources, null).map(hashBatch);
    const expected = stageOutputHash(uninterrupted);

    const processed: string[][] = [];
    const committed: DreamCheckpoint[] = [];
    const firstRun = batchSources(sources, null).slice(0, 2);
    firstRun.forEach((batch, index) => {
      processed.push([...batch]);
      committed.push(
        checkpoint({
          batchIndex: index,
          lastSourceId: batch[batch.length - 1] ?? null,
          stageOutputHash: hashBatch(batch),
        }),
      );
    });

    const resume = nextResumePoint(committed, 3);
    expect(resume.nextBatchIndex).toBe(2);
    const remaining = batchSources(sources, resume.afterSourceId);
    expect(remaining).toHaveLength(3);
    const reprocessed = new Set(remaining.flat());
    for (const done of processed.flat()) {
      expect(reprocessed.has(done)).toBe(false);
    }
    const hashes = [...committed.map((cp) => cp.stageOutputHash), ...remaining.map(hashBatch)];
    expect(stageOutputHash(hashes)).toBe(expected);
  });

  it('derives cache keys from stage, input and model profile', () => {
    const key = modelCacheKey(3, 'abc', 'fast');
    expect(key).toBe(sha256Hex('3:abc:fast'));
    expect(modelCacheKey(3, 'abc', 'deep')).not.toBe(key);
  });
});

describe('bootGuard', () => {
  const ok = {
    uptimeSinceWakeS: 90,
    cpuPct: 59,
    thermal: 'fair',
    onAc: false,
    batteryPct: 35,
  } as const;

  it('passes at the boundaries', () => {
    expect(bootGuard(ok)).toBe(true);
    expect(bootGuard({ ...ok, thermal: 'nominal', onAc: true, batteryPct: 1 })).toBe(true);
  });

  it('fails just outside each boundary', () => {
    expect(bootGuard({ ...ok, uptimeSinceWakeS: 89 })).toBe(false);
    expect(bootGuard({ ...ok, cpuPct: 60 })).toBe(false);
    expect(bootGuard({ ...ok, thermal: 'serious' })).toBe(false);
    expect(bootGuard({ ...ok, thermal: 'critical' })).toBe(false);
    expect(bootGuard({ ...ok, batteryPct: 34 })).toBe(false);
  });
});

describe('idleGate and cloud writes', () => {
  it('requires ten idle minutes on AC power', () => {
    expect(idleGate({ idleMinutes: 10, onAc: true })).toBe(true);
    expect(idleGate({ idleMinutes: 9, onAc: true })).toBe(false);
    expect(idleGate({ idleMinutes: 30, onAc: false })).toBe(false);
  });

  it('lets cloud workers write only proposals', () => {
    expect(cloudWriteAllowed('work.proposal')).toBe(true);
    expect(cloudWriteAllowed('public.knowledge_unit')).toBe(false);
    expect(cloudWriteAllowed('')).toBe(false);
  });
});
