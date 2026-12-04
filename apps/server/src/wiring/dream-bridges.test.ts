// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { DreamRunRow, DreamRunStatusView, StageCheckpoint } from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { DreamRunRouteBridge, type DreamRunOperations } from './dream-bridges.js';
import { TEST_CONTEXT } from './test-support.js';

const BRAIN_ID = '0191a2b3-0000-7000-8000-000000000001';
const RUN_ID = '0191a2b3-0000-7000-8000-0000000000aa';
const NO_INPUT = { params: undefined, query: undefined, body: undefined } as const;
const LIST_INPUT = { params: undefined, query: {}, body: undefined } as const;
const EMPTY_BODY = { params: undefined, query: undefined, body: {} } as const;

function run(overrides: Partial<DreamRunRow> = {}): DreamRunRow {
  return {
    id: RUN_ID,
    workspaceId: BRAIN_ID,
    mode: 'manual',
    scope: null,
    stage: 3,
    stagesPlanned: [1, 2, 3, 4],
    status: 'running',
    leaseEpoch: 7,
    leaseHolder: 'holder',
    leaseExpiresAt: '2026-03-02T10:02:00.000Z',
    startedAt: '2026-03-02T10:00:00.000Z',
    activeMs: 1000,
    ...overrides,
  };
}

const CHECKPOINT: StageCheckpoint = {
  runId: RUN_ID,
  stage: 3,
  batchIndex: 2,
  lastSourceId: 'source-9',
  stageOutputHash: 'sha256:' + 'a'.repeat(64),
  leaseEpoch: 7,
};

class FakeOperations implements DreamRunOperations {
  runs: DreamRunRow[] = [];
  readonly seen: UseCaseContext[] = [];
  readonly paused: string[] = [];
  pauseResult: Result<void> = ok(undefined);

  list(ctx: UseCaseContext, limit: number): Promise<Result<readonly DreamRunRow[]>> {
    this.seen.push(ctx);
    return Promise.resolve(ok(this.runs.slice(0, limit)));
  }

  status(ctx: UseCaseContext, runId: string): Promise<Result<DreamRunStatusView>> {
    this.seen.push(ctx);
    const found = this.runs.find((candidate) => candidate.id === runId);
    return Promise.resolve(
      found === undefined
        ? err(appError('not_found', 'missing'))
        : ok({ run: found, checkpoint: CHECKPOINT }),
    );
  }

  pause(ctx: UseCaseContext, runId: string): Promise<Result<void>> {
    this.seen.push(ctx);
    this.paused.push(runId);
    if (this.pauseResult.ok && this.runs[0] !== undefined) {
      this.runs[0] = { ...this.runs[0], status: 'paused' };
    }
    return Promise.resolve(this.pauseResult);
  }
}

const workspaces = {
  contextOf: (ctx: UseCaseContext): Promise<Result<UseCaseContext>> =>
    Promise.resolve(ok({ ...ctx, workspaceId: BRAIN_ID })),
};

function bridgeOver(operations: DreamRunOperations): DreamRunRouteBridge {
  return new DreamRunRouteBridge(operations, workspaces);
}

describe('DreamRunRouteBridge', () => {
  it('lists runs newest first under the brain workspace id with a closed cursor', async () => {
    const operations = new FakeOperations();
    operations.runs = [run(), run({ id: '0191a2b3-0000-7000-8000-0000000000ab', status: 'completed' })];

    const listed = await bridgeOver(operations).list(TEST_CONTEXT, LIST_INPUT);

    expect(listed).toEqual(
      ok({
        items: [
          { id: RUN_ID, status: 'running', startedAt: '2026-03-02T10:00:00.000Z' },
          {
            id: '0191a2b3-0000-7000-8000-0000000000ab',
            status: 'completed',
            startedAt: '2026-03-02T10:00:00.000Z',
          },
        ],
        nextCursor: null,
      }),
    );
    expect(operations.seen[0]?.workspaceId).toBe(BRAIN_ID);
  });

  it('lists a paused run as running because the listing has no paused value', async () => {
    const operations = new FakeOperations();
    operations.runs = [run({ status: 'paused' })];

    const listed = await bridgeOver(operations).list(TEST_CONTEXT, LIST_INPUT);

    expect(listed.ok && listed.value.items[0]?.status).toBe('running');
  });

  it('refuses a cursor because the listing never issues one', async () => {
    const operations = new FakeOperations();

    const listed = await bridgeOver(operations).list(TEST_CONTEXT, {
      ...LIST_INPUT,
      query: { cursor: 'abc' },
    });

    expect(listed.ok ? null : listed.error.code).toBe('validation_failed');
    expect(operations.seen).toEqual([]);
  });

  it('reports idle with no stage while no run has been recorded', async () => {
    const status = await bridgeOver(new FakeOperations()).status(TEST_CONTEXT, NO_INPUT);

    expect(status).toEqual(ok({ state: 'idle', stage: null, cursor: null, leaseEpoch: 0 }));
  });

  it('reports the stage, cursor and lease epoch of a running run', async () => {
    const operations = new FakeOperations();
    operations.runs = [run()];

    const status = await bridgeOver(operations).status(TEST_CONTEXT, NO_INPUT);

    expect(status).toEqual(ok({ state: 'running', stage: 3, cursor: 'source-9', leaseEpoch: 7 }));
  });

  it('reports idle once the latest run has finished', async () => {
    const operations = new FakeOperations();
    operations.runs = [run({ status: 'budget_stopped', leaseEpoch: 9 })];

    const status = await bridgeOver(operations).status(TEST_CONTEXT, NO_INPUT);

    expect(status).toEqual(ok({ state: 'idle', stage: null, cursor: null, leaseEpoch: 9 }));
  });

  it('pauses the latest run and reports the paused state', async () => {
    const operations = new FakeOperations();
    operations.runs = [run()];

    const status = await bridgeOver(operations).pause(TEST_CONTEXT, EMPTY_BODY);

    expect(operations.paused).toEqual([RUN_ID]);
    expect(status).toEqual(ok({ state: 'paused', stage: 3, cursor: 'source-9', leaseEpoch: 7 }));
  });

  it('answers not found when there is no run to pause', async () => {
    const operations = new FakeOperations();

    const status = await bridgeOver(operations).pause(TEST_CONTEXT, EMPTY_BODY);

    expect(status.ok ? null : status.error.code).toBe('not_found');
    expect(operations.paused).toEqual([]);
  });

  it('returns the orchestrator refusal when the run cannot pause', async () => {
    const operations = new FakeOperations();
    operations.runs = [run({ status: 'completed' })];
    operations.pauseResult = err(appError('precondition_failed', 'only a running run can pause'));

    const status = await bridgeOver(operations).pause(TEST_CONTEXT, EMPTY_BODY);

    expect(status.ok ? null : status.error.code).toBe('precondition_failed');
  });

  it('answers unavailable for starting and resuming runs', async () => {
    const bridge = bridgeOver(new FakeOperations());

    const started = await bridge.start(TEST_CONTEXT, {
      params: undefined,
      query: undefined,
      body: { mode: 'quick' },
    });
    const resumed = await bridge.resume(TEST_CONTEXT, EMPTY_BODY);

    expect(started.ok ? null : started.error.code).toBe('unavailable');
    expect(resumed.ok ? null : resumed.error.code).toBe('unavailable');
  });
});
