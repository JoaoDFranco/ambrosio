// SPDX-License-Identifier: Apache-2.0
// Dream state machine: seven checkpointed stages, lease fencing, resumable batches and run gates.

import { appError, err, ok, sha256Hex, type AppError, type Result } from '@ambrosio/kernel';

export const DREAM_STAGES = [
  { n: 1, key: 'snapshot' },
  { n: 2, key: 'graph_lint_cluster' },
  { n: 3, key: 'independent_recurrence' },
  { n: 4, key: 'candidate_extraction_merge' },
  { n: 5, key: 'update_classification' },
  { n: 6, key: 'held_out_replay_summary' },
  { n: 7, key: 'morning_triage' },
] as const;

export const DREAM_MODES = [
  'wake_catchup',
  'manual_quick',
  'manual_full',
  'manual_stage',
  'cloud_worker',
] as const;
export const DREAM_MICRO_BATCH = 10;
export const DREAM_EXECUTION_MODES = ['local_wake', 'manual', 'cloud_worker'] as const;

const BOOT_MIN_UPTIME_SECONDS = 90;
const BOOT_MAX_CPU_PERCENT = 60;
const BOOT_MIN_BATTERY_PERCENT = 35;
const IDLE_MIN_MINUTES = 10;
const CLOUD_WRITE_TARGET = 'work.proposal';

export type DreamMode = (typeof DREAM_MODES)[number];
export type DreamExecutionMode = (typeof DREAM_EXECUTION_MODES)[number];

export type DreamCheckpoint = {
  readonly stage: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly lastSourceId: string | null;
  readonly stageOutputHash: string;
  readonly leaseEpoch: number;
  readonly batchIndex: number;
};

export type DreamRunV2 = {
  readonly id: string;
  readonly mode: DreamMode;
  readonly leaseOwner: string;
  readonly leaseEpoch: number;
  readonly leaseExpires: string;
  readonly currentStage: number;
  readonly status: 'running' | 'paused' | 'completed' | 'failed';
  readonly stagesPlanned: readonly number[];
};

export type DreamLease = {
  readonly owner: string;
  readonly epoch: number;
  readonly expiresAt: string;
};

export type DreamRunEvent =
  | { readonly kind: 'stage_completed'; readonly stage: number }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'fail'; readonly reason: string }
  | { readonly kind: 'lease_lost' };

export type DreamBootInput = {
  readonly uptimeSinceWakeS: number;
  readonly cpuPct: number;
  readonly thermal: 'nominal' | 'fair' | 'serious' | 'critical';
  readonly onAc: boolean;
  readonly batteryPct: number;
};

const ALL_STAGES: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
const QUICK_STAGES: readonly number[] = [1, 2, 7];
const IDLE_STAGES: readonly number[] = [3, 4, 5, 6];

/** Stages a run executes for its mode; a wake catch-up defers the idle stages behind triage. */
export function planStages(mode: DreamMode, stage?: number): Result<readonly number[], AppError> {
  switch (mode) {
    case 'wake_catchup':
      return ok([...QUICK_STAGES, ...IDLE_STAGES]);
    case 'manual_quick':
      return ok(QUICK_STAGES);
    case 'manual_full':
    case 'cloud_worker':
      return ok(ALL_STAGES);
    case 'manual_stage':
      if (stage === undefined || !Number.isInteger(stage) || stage < 1 || stage > 7) {
        return err(appError('validation_failed', 'a manual stage run needs a stage from 1 to 7'));
      }
      return ok([stage]);
  }
}

/** Grants a lease when free or expired, renews it for the same owner, and refuses a live holder. */
export function acquireLease(
  current: DreamLease | null,
  request: { readonly owner: string; readonly now: string; readonly ttlMs: number },
): Result<DreamLease, AppError> {
  const nowMs = Date.parse(request.now);
  if (Number.isNaN(nowMs) || !Number.isFinite(request.ttlMs) || request.ttlMs <= 0) {
    return err(appError('validation_failed', 'lease request needs a valid time and positive ttl'));
  }
  const expiresAt = new Date(nowMs + request.ttlMs).toISOString();
  if (current === null) {
    return ok({ owner: request.owner, epoch: 1, expiresAt });
  }
  const expiresMs = Date.parse(current.expiresAt);
  const live = !Number.isNaN(expiresMs) && expiresMs > nowMs;
  if (live && current.owner === request.owner) {
    return ok({ owner: request.owner, epoch: current.epoch, expiresAt });
  }
  if (live) {
    return err(appError('conflict', 'dream lease is held by another worker'));
  }
  return ok({ owner: request.owner, epoch: current.epoch + 1, expiresAt });
}

export function executionModeOf(mode: DreamMode): DreamExecutionMode {
  switch (mode) {
    case 'wake_catchup':
      return 'local_wake';
    case 'manual_quick':
    case 'manual_full':
    case 'manual_stage':
      return 'manual';
    case 'cloud_worker':
      return 'cloud_worker';
  }
}

function withStatus(run: DreamRunV2, status: DreamRunV2['status']): DreamRunV2 {
  return { ...run, status };
}

/** Moves a run through its lifecycle; completed and failed runs are terminal. */
export function transitionDreamRun(
  run: DreamRunV2,
  event: DreamRunEvent,
): Result<DreamRunV2, AppError> {
  if (run.status === 'completed' || run.status === 'failed') {
    return err(appError('precondition_failed', 'dream run has already finished'));
  }
  switch (event.kind) {
    case 'stage_completed': {
      if (run.status !== 'running') {
        return err(appError('precondition_failed', 'only a running dream run can finish a stage'));
      }
      if (event.stage !== run.currentStage) {
        return err(appError('precondition_failed', 'completed stage is not the current stage'));
      }
      const index = run.stagesPlanned.indexOf(run.currentStage);
      if (index < 0) {
        return err(appError('precondition_failed', 'current stage is not in the planned list'));
      }
      const next = run.stagesPlanned[index + 1];
      if (next === undefined) {
        return ok(withStatus(run, 'completed'));
      }
      return ok({ ...run, currentStage: next });
    }
    case 'pause':
      if (run.status !== 'running') {
        return err(appError('precondition_failed', 'only a running dream run can pause'));
      }
      return ok(withStatus(run, 'paused'));
    case 'resume':
      if (run.status !== 'paused') {
        return err(appError('precondition_failed', 'only a paused dream run can resume'));
      }
      return ok(withStatus(run, 'running'));
    case 'fail':
      return ok(withStatus(run, 'failed'));
    case 'lease_lost':
      return ok(withStatus(run, 'paused'));
  }
}

/** A checkpoint commits only for the live lease epoch and a planned stage. */
export function assertFencedCommit(
  run: DreamRunV2,
  cp: DreamCheckpoint,
  liveEpoch: number,
): Result<DreamCheckpoint, AppError> {
  if (cp.leaseEpoch !== liveEpoch) {
    return err(appError('conflict', 'checkpoint belongs to a stale lease epoch'));
  }
  if (!run.stagesPlanned.includes(cp.stage)) {
    return err(appError('precondition_failed', 'checkpoint stage is not planned for this run'));
  }
  return ok(cp);
}

/** Where a resumed stage continues: after the last committed batch. */
export function nextResumePoint(
  checkpoints: readonly DreamCheckpoint[],
  stage: number,
): { readonly afterSourceId: string | null; readonly nextBatchIndex: number } {
  let latest: DreamCheckpoint | null = null;
  for (const checkpoint of checkpoints) {
    if (checkpoint.stage !== stage) {
      continue;
    }
    if (latest === null || checkpoint.batchIndex > latest.batchIndex) {
      latest = checkpoint;
    }
  }
  if (latest === null) {
    return { afterSourceId: null, nextBatchIndex: 0 };
  }
  return { afterSourceId: latest.lastSourceId, nextBatchIndex: latest.batchIndex + 1 };
}

/** Sorted, de-duplicated source ids after the cursor, in micro-batches. */
export function batchSources(
  sourceIds: readonly string[],
  afterSourceId: string | null,
): readonly (readonly string[])[] {
  const remaining = [...new Set(sourceIds)]
    .filter((id) => afterSourceId === null || id > afterSourceId)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const batches: string[][] = [];
  for (let index = 0; index < remaining.length; index += DREAM_MICRO_BATCH) {
    batches.push(remaining.slice(index, index + DREAM_MICRO_BATCH));
  }
  return batches;
}

/** Stage output identity: the ordered batch hashes folded into one digest. */
export function stageOutputHash(batchHashes: readonly string[]): string {
  return sha256Hex(batchHashes.join(':'));
}

export function modelCacheKey(stage: number, inputSha256: string, modelProfile: string): string {
  return sha256Hex(`${stage}:${inputSha256}:${modelProfile}`);
}

/** A wake catch-up may start only on a settled, cool machine with enough power. */
export function bootGuard(input: DreamBootInput): boolean {
  if (input.uptimeSinceWakeS < BOOT_MIN_UPTIME_SECONDS || input.cpuPct >= BOOT_MAX_CPU_PERCENT) {
    return false;
  }
  if (input.thermal !== 'nominal' && input.thermal !== 'fair') {
    return false;
  }
  return input.onAc || input.batteryPct >= BOOT_MIN_BATTERY_PERCENT;
}

export function idleGate(input: { readonly idleMinutes: number; readonly onAc: boolean }): boolean {
  return input.idleMinutes >= IDLE_MIN_MINUTES && input.onAc;
}

/** Cloud workers may write proposals only. */
export function cloudWriteAllowed(target: string): boolean {
  return target === CLOUD_WRITE_TARGET;
}
