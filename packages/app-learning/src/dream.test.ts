/* eslint-disable @typescript-eslint/require-await -- in-memory doubles implement async ports without awaiting */
// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { AppError, Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import type { ToggleMode } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { startDreamRun } from '@ambrosio/domain-learning';
import { DEFAULT_DREAM_BUDGET, DreamService } from './dream';
import type { DreamRunInput, DreamRunner, StoredDreamRun } from './ports/dream';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function storedRun(id: string, overrides: Partial<StoredDreamRun> = {}): StoredDreamRun {
  let counter = 0;
  const state = startDreamRun({
    watermark: 4,
    budget: DEFAULT_DREAM_BUDGET,
    dreamEnabled: 'on',
    newId: {
      next: () => {
        counter += 1;
        return `${id}-${counter}`;
      },
    },
  });
  if (!state.ok) {
    throw new Error(state.error.message);
  }
  return {
    id,
    workspaceId: ctx.workspaceId,
    trigger: 'manual',
    status: 'running',
    watermark: state.value.watermark,
    phase: state.value.phase,
    budget: state.value.budget,
    spent: state.value.spent,
    checkpoint: null,
    reportId: state.value.reportId,
    report: null,
    reportExtras: null,
    state: state.value,
    startedAt: '2026-03-02T03:00:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

type Call =
  | { readonly method: 'run'; readonly input: DreamRunInput }
  | { readonly method: 'resume'; readonly runId: string }
  | { readonly method: 'list' }
  | { readonly method: 'get'; readonly runId: string };

class ScriptedRunner implements DreamRunner {
  readonly calls: Call[] = [];
  runs: StoredDreamRun[] = [];
  failure: AppError | null = null;

  async run(_ctx: UseCaseContext, input: DreamRunInput): Promise<Result<StoredDreamRun, AppError>> {
    this.calls.push({ method: 'run', input });
    return this.failure !== null ? err(this.failure) : ok(this.runs[0] ?? storedRun('run-new'));
  }

  async resume(_ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun, AppError>> {
    this.calls.push({ method: 'resume', runId });
    return this.failure !== null ? err(this.failure) : ok(this.runs[0] ?? storedRun(runId));
  }

  async list(): Promise<Result<readonly StoredDreamRun[], AppError>> {
    this.calls.push({ method: 'list' });
    return this.failure !== null ? err(this.failure) : ok(this.runs);
  }

  async get(_ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun | null, AppError>> {
    this.calls.push({ method: 'get', runId });
    if (this.failure !== null) {
      return err(this.failure);
    }
    return ok(this.runs.find((run) => run.id === runId) ?? null);
  }
}

function build(mode: ToggleMode = 'on'): { service: DreamService; runner: ScriptedRunner } {
  const runner = new ScriptedRunner();
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-03-02T03:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles({ 'dream.enabled': mode }),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  return { service: new DreamService(deps, { runner }), runner };
}

function failureOf<T>(result: Result<T, AppError>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

describe('DreamService facade', () => {
  it('starts a run through the runner with the default budget', async () => {
    const { service, runner } = build();
    const result = await service.start(ctx, { trigger: 'nightly' });
    expect(result.ok && result.value.id).toBe('run-new');
    expect(runner.calls).toEqual([
      { method: 'run', input: { trigger: 'nightly', budget: DEFAULT_DREAM_BUDGET } },
    ]);
  });

  it('passes an explicit budget through unchanged', async () => {
    const { service, runner } = build();
    await service.start(ctx, { trigger: 'manual', budget: { usd: 1, minutes: 10 } });
    expect(runner.calls).toEqual([
      { method: 'run', input: { trigger: 'manual', budget: { usd: 1, minutes: 10 } } },
    ]);
  });

  it('refuses to start while the dream toggle is off and never calls the runner', async () => {
    const { service, runner } = build('off');
    const result = await service.start(ctx, { trigger: 'nightly' });
    expect(failureOf(result).code).toBe('toggle_off');
    expect(runner.calls).toEqual([]);
  });

  it('refuses a negative or non-finite budget before calling the runner', async () => {
    const { service, runner } = build();
    const negative = await service.start(ctx, {
      trigger: 'manual',
      budget: { usd: -1, minutes: 5 },
    });
    const infinite = await service.start(ctx, {
      trigger: 'manual',
      budget: { usd: 1, minutes: Number.POSITIVE_INFINITY },
    });
    expect(failureOf(negative).code).toBe('validation_failed');
    expect(failureOf(infinite).code).toBe('validation_failed');
    expect(runner.calls).toEqual([]);
  });

  it('passes a runner failure from start through unchanged', async () => {
    const { service, runner } = build();
    runner.failure = appError('conflict', 'another dream run is still in progress');
    const result = await service.start(ctx, { trigger: 'nightly' });
    expect(failureOf(result)).toEqual(runner.failure);
  });

  it('delegates resume with the run id and passes its result through', async () => {
    const { service, runner } = build();
    runner.runs = [storedRun('run-7', { status: 'completed' })];
    const result = await service.resume(ctx, 'run-7');
    expect(result.ok && result.value.status).toBe('completed');
    expect(runner.calls).toEqual([{ method: 'resume', runId: 'run-7' }]);
  });

  it('passes a runner failure from resume through unchanged', async () => {
    const { service, runner } = build();
    runner.failure = appError('not_found', 'dream run not found');
    expect(failureOf(await service.resume(ctx, 'missing'))).toEqual(runner.failure);
  });

  it('lists the runs the runner returns', async () => {
    const { service, runner } = build();
    runner.runs = [storedRun('run-1'), storedRun('run-2')];
    const result = await service.list(ctx);
    expect(result.ok && result.value.map((run) => run.id)).toEqual(['run-1', 'run-2']);
    expect(runner.calls).toEqual([{ method: 'list' }]);
  });

  it('passes a runner failure from list through unchanged', async () => {
    const { service, runner } = build();
    runner.failure = appError('unavailable', 'store down');
    expect(failureOf(await service.list(ctx))).toEqual(runner.failure);
  });

  it('gets one run and returns null for an unknown id', async () => {
    const { service, runner } = build();
    runner.runs = [storedRun('run-1')];
    const found = await service.get(ctx, 'run-1');
    const missing = await service.get(ctx, 'run-9');
    expect(found.ok && found.value?.id).toBe('run-1');
    expect(missing.ok && missing.value).toBeNull();
  });

  it('passes a runner failure from get through unchanged', async () => {
    const { service, runner } = build();
    runner.failure = appError('unavailable', 'store down');
    expect(failureOf(await service.get(ctx, 'run-1'))).toEqual(runner.failure);
  });
});
