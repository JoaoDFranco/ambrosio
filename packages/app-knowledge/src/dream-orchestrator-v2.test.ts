// SPDX-License-Identifier: Apache-2.0
import { sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  BOOT_GUARD,
  DEFAULT_DREAM_RUN_BUDGET,
  DREAM_LEASE_TTL_MS,
  IDLE_BATCH_MIN_IDLE_MS,
  type DreamRunInput,
} from './dream-orchestrator-v2';
import type { DreamRunRow, DreamStage, HostSnapshot } from './ports/dream-v2';
import {
  buildDreamHarness,
  candidateDraft,
  dreamEpisode,
  dreamUnit,
  type DreamHarness,
} from './testing/dream-v2-fakes';

const HOLDER = 'worker-1';

function manual(depth: DreamRunInput['depth'], extra: Partial<DreamRunInput> = {}): DreamRunInput {
  return { mode: 'manual', depth, holder: HOLDER, ...extra };
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function failure(result: {
  ok: boolean;
  error?: { code: string; details?: Readonly<Record<string, unknown>> };
}): {
  code: string;
  details?: Readonly<Record<string, unknown>>;
} {
  if (result.ok || result.error === undefined) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

function seedEpisodes(h: DreamHarness, count: number): void {
  h.cursor.episodes = Array.from({ length: count }, (_, index) =>
    dreamEpisode(`ep-${String(index).padStart(3, '0')}`),
  );
  for (const episode of h.cursor.episodes) {
    const tag = sha256Hex(episode.sourceId).slice(0, 24);
    h.models.candidatesBySource.set(episode.sourceId, [
      candidateDraft({
        unitKey: `acme/${tag}`,
        assertion: `Fact ${tag} holds.`,
        statement: `Fact ${tag} holds.`,
      }),
    ]);
  }
}

function stagesOf(h: DreamHarness): DreamStage[] {
  const seen: DreamStage[] = [];
  for (const checkpoint of h.runs.checkpoints) {
    if (!seen.includes(checkpoint.stage)) {
      seen.push(checkpoint.stage);
    }
  }
  return seen;
}

function lastHashByStage(h: DreamHarness): Record<number, string> {
  const hashes: Record<number, string> = {};
  for (const checkpoint of h.runs.checkpoints) {
    hashes[checkpoint.stage] = checkpoint.stageOutputHash;
  }
  return hashes;
}

async function leaseElsewhere(h: DreamHarness): Promise<DreamRunRow> {
  const row = await h.deps.uow.run((tx) =>
    h.runs.acquireLease(tx, {
      workspaceId: h.ctx.workspaceId,
      holder: 'someone-else',
      mode: 'manual',
      scope: null,
      stagesPlanned: [1],
      resumeRunId: null,
      ttlMs: DREAM_LEASE_TTL_MS,
      now: h.clock.iso(),
    }),
  );
  const leased = unwrap(row);
  if (leased === null) {
    throw new Error('expected a lease');
  }
  return leased;
}

describe('dream orchestrator lease', () => {
  it('refuses a second run while a lease is live', async () => {
    const h = buildDreamHarness();
    await leaseElsewhere(h);
    const result = await h.orchestrator.run(h.ctx, manual('quick'));
    expect(failure(result)).toMatchObject({
      code: 'conflict',
      details: { reason: 'dream_run_active' },
    });
  });

  it('takes the lease again once the previous one expired', async () => {
    const h = buildDreamHarness();
    await leaseElsewhere(h);
    h.clock.advanceMs(DREAM_LEASE_TTL_MS + 1);
    const result = await h.orchestrator.run(h.ctx, manual('quick'));
    expect(unwrap(result).status).toBe('completed');
  });

  it('stops without writing when the lease epoch moved on before a commit', async () => {
    const h = buildDreamHarness();
    h.units.units = [
      dreamUnit({ id: 'u1', statement: 'Invoices close on the last business day.' }),
    ];
    h.lint.findings = [{ kind: 'duplicate_key', unitId: 'u1', detail: 'twice' }];
    h.pipeline.verdict = () => {
      for (const row of h.runs.rows.values()) {
        h.runs.stealLease(row.id);
      }
      return 'ready';
    };
    const result = await h.orchestrator.run(h.ctx, manual('quick'));
    expect(failure(result).code).toBe('conflict');
    expect(h.pipeline.staged).toHaveLength(0);
    expect(stagesOf(h)).toEqual([1]);
  });

  it('stops with a conflict when the lease cannot be renewed', async () => {
    const h = buildDreamHarness();
    h.runs.afterCommit = (checkpoint) => {
      h.runs.stealLease(checkpoint.runId);
    };
    const result = await h.orchestrator.run(h.ctx, manual('quick'));
    expect(failure(result)).toMatchObject({ code: 'conflict', details: { reason: 'lease_lost' } });
    expect(stagesOf(h)).toEqual([1]);
  });
});

describe('dream orchestrator lease fencing', () => {
  it('conflicts without side effects when a newer run took over after the lease expired', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    h.runs.afterCommit = (checkpoint) => {
      h.runs.expireLease(checkpoint.runId);
    };
    const first = await h.orchestrator.run(h.ctx, manual('full'));
    expect(failure(first)).toMatchObject({ code: 'conflict', details: { reason: 'lease_lost' } });
    const [runA] = [...h.runs.rows.values()];
    if (runA === undefined) {
      throw new Error('expected the first run');
    }
    h.runs.afterCommit = null;
    const runB = await leaseElsewhere(h);
    expect(runB.leaseEpoch).toBeGreaterThan(runA.leaseEpoch);

    const checkpointsBefore = h.runs.checkpoints.length;
    const stagedBefore = h.pipeline.staged.length;
    const eventsBefore = h.events.events.length;
    const stale = await h.deps.uow.run((tx) =>
      h.runs.commitCheckpoint(tx, {
        runId: runA.id,
        stage: 2,
        batchIndex: 0,
        lastSourceId: null,
        stageOutputHash: 'late',
        leaseEpoch: runA.leaseEpoch,
      }),
    );
    expect(failure(stale).code).toBe('conflict');
    const status = await h.deps.uow.run((tx) =>
      h.runs.setStatus(tx, { runId: runA.id, epoch: runA.leaseEpoch, status: 'completed' }),
    );
    expect(failure(status).code).toBe('conflict');
    expect(h.runs.checkpoints).toHaveLength(checkpointsBefore);
    expect(h.pipeline.staged).toHaveLength(stagedBefore);
    expect(h.events.events).toHaveLength(eventsBefore);
    expect(h.runs.rows.get(runA.id)?.status).toBe('running');
  });

  it('refuses to renew an expired lease or one held by someone else', async () => {
    const h = buildDreamHarness();
    const row = await leaseElsewhere(h);
    const renew = (holder: string, now: string): Promise<boolean> =>
      h.deps.uow
        .run((tx) =>
          h.runs.renewLease(tx, {
            runId: row.id,
            holder,
            epoch: row.leaseEpoch,
            activeMs: 0,
            now: now,
            ttlMs: DREAM_LEASE_TTL_MS,
          }),
        )
        .then(unwrap);
    expect(await renew('intruder', h.clock.iso())).toBe(false);
    expect(await renew('someone-else', h.clock.iso())).toBe(true);
    h.clock.advanceMs(DREAM_LEASE_TTL_MS + 1);
    expect(await renew('someone-else', h.clock.iso())).toBe(false);
  });
});

describe('dream orchestrator stages', () => {
  it('runs exactly stages one, two and seven for a quick manual run', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    const run = unwrap(await h.orchestrator.run(h.ctx, manual('quick')));
    expect(run.status).toBe('completed');
    expect(stagesOf(h)).toEqual([1, 2, 7]);
    expect(h.models.extractCalls).toEqual([]);
  });

  it('runs all seven stages for a full manual run and completes it', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    const run = unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    expect(run.status).toBe('completed');
    expect(stagesOf(h)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(h.events.events.map((event) => event.type)).toContain('dream.completed');
    expect(
      h.events.events.filter((event) => event.type === 'dream.stage_checkpointed').length,
    ).toBe(h.runs.checkpoints.length);
  });

  it('refuses a single-stage run without the earlier checkpoints', async () => {
    const h = buildDreamHarness();
    const result = await h.orchestrator.run(h.ctx, manual({ stage: 4 }));
    expect(failure(result)).toMatchObject({
      code: 'precondition_failed',
      details: { reason: 'earlier_stage_missing' },
    });
  });

  it('runs a single stage when the previous run reached the stage before it', async () => {
    const h = buildDreamHarness();
    unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    h.runs.checkpoints.length = 0;
    const previous = [...h.runs.rows.values()][0];
    expect(previous).toBeDefined();
    h.runs.checkpoints.push({
      runId: previous?.id ?? '',
      stage: 6,
      batchIndex: 0,
      lastSourceId: null,
      stageOutputHash: 'h',
      leaseEpoch: previous?.leaseEpoch ?? 1,
    });
    const run = unwrap(await h.orchestrator.run(h.ctx, manual({ stage: 7 })));
    expect(run.status).toBe('completed');
    expect(h.triage.written.length).toBeGreaterThan(0);
  });

  it('refuses a cloud worker run while the cloud replica is off', async () => {
    const h = buildDreamHarness();
    h.cloudReplica.on = false;
    const result = await h.orchestrator.run(h.ctx, {
      mode: 'cloud_worker',
      depth: 'full',
      holder: HOLDER,
    });
    expect(failure(result).code).toBe('toggle_off');
    expect(h.runs.rows.size).toBe(0);
  });

  it('runs all stages for a cloud worker when the replica is on', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 3);
    const run = unwrap(
      await h.orchestrator.run(h.ctx, { mode: 'cloud_worker', depth: 'full', holder: HOLDER }),
    );
    expect(run.status).toBe('completed');
    expect(stagesOf(h)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('refuses to start when the dream cycle is switched off', async () => {
    const h = buildDreamHarness({ toggles: { 'dream.enabled': 'off' } });
    expect(failure(await h.orchestrator.run(h.ctx, manual('quick'))).code).toBe('toggle_off');
  });
});

describe('dream orchestrator local wake', () => {
  const failing: readonly (readonly [string, Partial<HostSnapshot>])[] = [
    ['uptime since wake is too short', { uptimeSinceWakeMs: BOOT_GUARD.minUptimeSinceWakeMs - 1 }],
    ['cpu load is at the limit', { cpuPercent: BOOT_GUARD.maxCpuPercent }],
    ['the machine is thermally throttled', { thermal: 'serious' }],
    [
      'the battery is low and unplugged',
      { onAc: false, batteryPercent: BOOT_GUARD.minBatteryPercent - 1 },
    ],
  ];

  for (const [title, host] of failing) {
    it(`returns the boot guard failure when ${title}`, async () => {
      const h = buildDreamHarness();
      h.host.host = { ...h.host.host, ...host };
      const result = await h.orchestrator.run(h.ctx, {
        mode: 'local_wake',
        depth: 'full',
        holder: HOLDER,
      });
      expect(failure(result)).toMatchObject({
        code: 'precondition_failed',
        details: { reason: 'boot_guard' },
      });
      expect(h.runs.rows.size).toBe(0);
    });
  }

  it('starts and runs every stage on a settled idle machine on power', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 3);
    const run = unwrap(
      await h.orchestrator.run(h.ctx, { mode: 'local_wake', depth: 'quick', holder: HOLDER }),
    );
    expect(run.status).toBe('completed');
    expect(stagesOf(h)).toEqual([1, 2, 7, 3, 4, 5, 6]);
  });

  it('pauses after the morning triage when the user is not idle', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 3);
    h.host.host = { ...h.host.host, userIdleMs: IDLE_BATCH_MIN_IDLE_MS - 1 };
    const run = unwrap(
      await h.orchestrator.run(h.ctx, { mode: 'local_wake', depth: 'quick', holder: HOLDER }),
    );
    expect(run.status).toBe('paused');
    expect(stagesOf(h)).toEqual([1, 2, 7]);
    expect(h.cursor.stamped.size).toBe(0);
  });
});

describe('dream orchestrator checkpoints and resume', () => {
  async function uninterrupted(): Promise<DreamHarness> {
    const h = buildDreamHarness();
    seedEpisodes(h, 50);
    unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    return h;
  }

  it('commits one checkpoint per micro-batch of ten episodes', async () => {
    const h = await uninterrupted();
    const stage4 = h.runs.checkpoints.filter((checkpoint) => checkpoint.stage === 4);
    expect(stage4.map((checkpoint) => checkpoint.batchIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(stage4.map((checkpoint) => checkpoint.lastSourceId)).toEqual([
      'ep-009',
      'ep-019',
      'ep-029',
      'ep-039',
      'ep-049',
    ]);
  });

  it('resumes from the exact batch after an abort without re-running committed batches', async () => {
    const reference = await uninterrupted();
    const h = buildDreamHarness();
    seedEpisodes(h, 50);
    const controller = new AbortController();
    h.runs.afterCommit = (checkpoint) => {
      if (checkpoint.stage === 4 && checkpoint.batchIndex === 1) {
        controller.abort();
      }
    };
    const paused = unwrap(
      await h.orchestrator.run(h.ctx, manual('full', { signal: controller.signal })),
    );
    expect(paused.status).toBe('paused');
    const callsBefore = h.models.extractCalls.length;
    expect(h.runs.checkpoints.filter((c) => c.stage === 4).map((c) => c.batchIndex)).toEqual([
      0, 1,
    ]);

    h.runs.afterCommit = null;
    const resumed = unwrap(
      await h.orchestrator.resume(h.ctx, { runId: paused.id, holder: HOLDER }),
    );
    expect(resumed.status).toBe('completed');
    expect(h.runs.checkpoints.filter((c) => c.stage === 4).map((c) => c.batchIndex)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    const secondRound = h.models.extractCalls.slice(callsBefore);
    const firstRound = h.models.extractCalls.slice(0, callsBefore);
    expect(secondRound.some((id) => firstRound.includes(id))).toBe(false);
    expect(h.models.extractCalls.length).toBe(reference.models.extractCalls.length);
    expect(lastHashByStage(h)).toEqual(lastHashByStage(reference));
    expect(h.pipeline.staged.map((c) => c.origin.key)).toEqual(
      reference.pipeline.staged.map((c) => c.origin.key),
    );
    expect(h.cursor.stamped.size).toBe(reference.cursor.stamped.size);
  });

  it('reports the latest checkpoint through the status view', async () => {
    const h = await uninterrupted();
    const [row] = [...h.runs.rows.values()];
    const view = unwrap(await h.orchestrator.status(h.ctx, row?.id ?? ''));
    expect(view.checkpoint?.stage).toBe(7);
    expect(view.run.status).toBe('completed');
    expect(unwrap(await h.orchestrator.list(h.ctx, 5))).toHaveLength(1);
  });

  it('refuses to resume a completed run', async () => {
    const h = await uninterrupted();
    const [row] = [...h.runs.rows.values()];
    const result = await h.orchestrator.resume(h.ctx, { runId: row?.id ?? '', holder: HOLDER });
    expect(failure(result).code).toBe('conflict');
  });

  it('reports a missing run as not found', async () => {
    const h = buildDreamHarness();
    const result = await h.orchestrator.resume(h.ctx, { runId: 'missing', holder: HOLDER });
    expect(failure(result).code).toBe('not_found');
  });

  it('pauses a running run by id', async () => {
    const h = buildDreamHarness();
    const row = await leaseElsewhere(h);
    unwrap(await h.orchestrator.pause(h.ctx, row.id));
    expect(h.runs.rows.get(row.id)?.status).toBe('paused');
    expect(failure(await h.orchestrator.pause(h.ctx, row.id)).code).toBe('precondition_failed');
  });
});

describe('dream orchestrator budget and proposal-only writes', () => {
  it('counts only active run time, not the wall-clock time spent paused', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    const controller = new AbortController();
    h.runs.afterCommit = (checkpoint) => {
      if (checkpoint.stage === 1) {
        controller.abort();
      }
    };
    const paused = unwrap(
      await h.orchestrator.run(h.ctx, manual('full', { signal: controller.signal })),
    );
    expect(paused.status).toBe('paused');
    h.runs.afterCommit = null;
    h.clock.advanceMs((DEFAULT_DREAM_RUN_BUDGET.minutes + 30) * 60_000);
    const resumed = unwrap(
      await h.orchestrator.resume(h.ctx, { runId: paused.id, holder: HOLDER }),
    );
    expect(resumed.status).toBe('completed');
  });

  it('emits a completed event when the budget stops a run', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    h.spend.usd = DEFAULT_DREAM_RUN_BUDGET.usd;
    unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    const completed = h.events.events.filter((event) => event.type === 'dream.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ status: 'budget_stopped' });
  });

  it('writes only proposals and checkpoints for a cloud worker', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    h.units.units = [
      dreamUnit({ id: 'u1', statement: 'Invoices close on the last business day.' }),
    ];
    h.lint.findings = [{ kind: 'duplicate_key', unitId: 'u1', detail: 'twice' }];
    h.dirty.entries = [{ unitId: 'u1', reason: 'contest_recheck' }];
    h.rechecks.pending = [{ contestId: 'c1', incumbentUnitId: 'u1' }];
    const run = unwrap(
      await h.orchestrator.run(h.ctx, { mode: 'cloud_worker', depth: 'full', holder: HOLDER }),
    );
    expect(run.status).toBe('completed');
    expect(h.pipeline.staged.length).toBeGreaterThan(0);
    expect(h.runs.checkpoints.length).toBeGreaterThan(0);
    expect(h.dirty.entries).toEqual([{ unitId: 'u1', reason: 'contest_recheck' }]);
    expect(h.triage.written).toHaveLength(0);
    expect(h.contestRecheck.calls).toHaveLength(0);
    expect(h.cursor.stamped.size).toBe(0);
  });

  it('refuses a wake run on battery when the charge level is unknown', async () => {
    const h = buildDreamHarness();
    h.host.host = { ...h.host.host, onAc: false, batteryPercent: null };
    const result = await h.orchestrator.run(h.ctx, {
      mode: 'local_wake',
      depth: 'quick',
      holder: HOLDER,
    });
    expect(failure(result)).toMatchObject({ details: { reason: 'boot_guard' } });
  });

  it('stops with the budget stopped status when spend reaches the allowance', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    h.spend.usd = DEFAULT_DREAM_RUN_BUDGET.usd;
    const run = unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    expect(run.status).toBe('budget_stopped');
    expect(h.runs.checkpoints).toHaveLength(0);
    expect(
      failure(await h.orchestrator.resume(h.ctx, { runId: run.id, holder: HOLDER })).code,
    ).toBe('conflict');
  });

  it('stops with the budget stopped status when the time allowance is used up', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 400);
    h.runs.afterCommit = () => {
      h.clock.advanceMs(DREAM_LEASE_TTL_MS - 1);
    };
    const run = unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    expect(run.status).toBe('budget_stopped');
    expect(run.activeMs).toBeGreaterThan(0);
    expect(stagesOf(h)).not.toContain(7);
  });

  it('writes only proposals, stamps and dream events', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 12);
    unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    expect(h.pipeline.staged.length).toBeGreaterThan(0);
    for (const candidate of h.pipeline.staged) {
      expect(candidate.proposal.kind.startsWith('ku_')).toBe(true);
      expect(candidate.origin.key.startsWith('dream:')).toBe(true);
    }
    const types = new Set(h.events.events.map((event) => event.type));
    expect([...types].sort()).toEqual(['dream.completed', 'dream.stage_checkpointed']);
  });

  it('records discarded proposals instead of staging them', async () => {
    const h = buildDreamHarness();
    seedEpisodes(h, 3);
    h.pipeline.verdict = () => 'discarded';
    const run = unwrap(await h.orchestrator.run(h.ctx, manual('full')));
    expect(run.status).toBe('completed');
    expect(h.pipeline.staged).toHaveLength(0);
    expect(h.pipeline.discarded.length).toBeGreaterThan(0);
  });
});
