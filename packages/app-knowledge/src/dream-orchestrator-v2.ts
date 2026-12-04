// SPDX-License-Identifier: Apache-2.0
// Dream orchestrator: runs the seven stages under a fenced lease, commits a checkpoint after every
// micro-batch of episodes and resumes a stopped run from its exact position. Every change leaves as
// a proposal; nothing here writes brain content.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  DREAM_MICRO_BATCH,
  assertFencedCommit,
  bootGuard,
  cloudWriteAllowed,
  nextResumePoint,
  planStages,
  transitionDreamRun,
  type DreamExecutionMode,
  type DreamMode,
  type DreamRunV2,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  createEvent,
  err,
  hashPayload,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';

import type { DreamCoreV2, ProposalDraft, StageOutput } from './dream-core-v2';
import type {
  CloudReplicaGate,
  DreamRunRepository,
  DreamRunRow,
  DreamRunStatus,
  DreamSourceCursor,
  DreamSpendMeter,
  DreamStage,
  EpisodeRef,
  HostConditions,
  HostSnapshot,
  StageCheckpoint,
} from './ports/dream-v2';
import { runOrRollback } from './tx-abort';
import type {
  PreparedProposal,
  ProposalCandidate,
  ValidatedProposalPipeline,
} from './validated-proposal-pipeline';

export const DREAM_LEASE_TTL_MS = 120_000;
export const BOOT_GUARD = {
  minUptimeSinceWakeMs: 90_000,
  maxCpuPercent: 60,
  minBatteryPercent: 35,
} as const;
export const IDLE_BATCH_MIN_IDLE_MS = 600_000;

/** Nightly allowance in US dollars and minutes. */
export const DEFAULT_DREAM_RUN_BUDGET = { usd: 5, minutes: 120 } as const;

const PROPOSAL_TARGET = 'work.proposal';
const BATCHED_STAGES: readonly DreamStage[] = [3, 4, 5];
const IDLE_STAGES: readonly DreamStage[] = [3, 4, 5, 6];
const MS_PER_MINUTE = 60_000;

export type DreamDepth = 'quick' | 'full' | { readonly stage: DreamStage };

export type DreamRunInput = {
  readonly mode: DreamExecutionMode;
  readonly depth: DreamDepth;
  readonly scope?: string;
  readonly holder: string;
  readonly signal?: AbortSignal;
};

export type DreamRunStatusView = {
  readonly run: DreamRunRow;
  readonly checkpoint: StageCheckpoint | null;
};

export type DreamOrchestratorPorts = {
  readonly runs: DreamRunRepository;
  readonly cursor: DreamSourceCursor;
  readonly host: HostConditions;
  readonly cloudReplica: CloudReplicaGate;
  readonly spend: DreamSpendMeter;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'prepare' | 'stageInTx' | 'discardInTx'>;
};

type PreparedBatch = {
  readonly ready: readonly PreparedProposal[];
  readonly discarded: readonly {
    readonly originKey: string;
    readonly reasons: readonly string[];
  }[];
};

function isDreamStage(value: number): value is DreamStage {
  return Number.isInteger(value) && value >= 1 && value <= 7;
}

function domainModeOf(mode: DreamExecutionMode, depth: DreamDepth): DreamMode {
  switch (mode) {
    case 'local_wake':
      return 'wake_catchup';
    case 'cloud_worker':
      return 'cloud_worker';
    case 'manual':
      if (depth === 'quick') {
        return 'manual_quick';
      }
      return depth === 'full' ? 'manual_full' : 'manual_stage';
  }
}

function domainModeOfRow(row: DreamRunRow): DreamMode {
  switch (row.mode) {
    case 'local_wake':
      return 'wake_catchup';
    case 'cloud_worker':
      return 'cloud_worker';
    case 'manual':
      if (row.stagesPlanned.length === 1) {
        return 'manual_stage';
      }
      return row.stagesPlanned.length === 3 ? 'manual_quick' : 'manual_full';
  }
}

function runStateOf(row: DreamRunRow, currentStage: DreamStage): DreamRunV2 {
  return {
    id: row.id,
    mode: domainModeOfRow(row),
    leaseOwner: row.leaseHolder,
    leaseEpoch: row.leaseEpoch,
    leaseExpires: row.leaseExpiresAt,
    currentStage,
    status: 'running',
    stagesPlanned: row.stagesPlanned,
  };
}

function hostPassesBootGuard(host: HostSnapshot): boolean {
  return bootGuard({
    uptimeSinceWakeS: host.uptimeSinceWakeMs / 1000,
    cpuPct: host.cpuPercent,
    thermal: host.thermal,
    onAc: host.onAc,
    batteryPct: host.batteryPercent ?? Number.NEGATIVE_INFINITY,
  });
}

export class DreamOrchestratorV2 {
  private readonly deps: AppDeps;
  private readonly ports: DreamOrchestratorPorts;
  private readonly core: DreamCoreV2;
  private readonly sessionStartMs = new WeakMap<DreamRunRow, number>();

  constructor(deps: AppDeps, ports: DreamOrchestratorPorts, core: DreamCoreV2) {
    this.deps = deps;
    this.ports = ports;
    this.core = core;
  }

  async run(ctx: UseCaseContext, input: DreamRunInput): Promise<Result<DreamRunRow>> {
    const stages = this.plan(input);
    if (!stages.ok) {
      return stages;
    }
    const allowed = await this.preflight(input.mode);
    if (!allowed.ok) {
      return allowed;
    }
    if (typeof input.depth === 'object' && input.depth.stage > 1) {
      const earlier = await this.hasEarlierCheckpoint(ctx, input.depth.stage);
      if (!earlier.ok) {
        return earlier;
      }
      if (!earlier.value) {
        return err(
          appError(
            'precondition_failed',
            'a single-stage run needs the earlier stage checkpoints',
            {
              reason: 'earlier_stage_missing',
            },
          ),
        );
      }
    }
    const leased = await this.lease(ctx, {
      holder: input.holder,
      mode: input.mode,
      scope: input.scope ?? null,
      stagesPlanned: stages.value,
      resumeRunId: null,
    });
    if (!leased.ok) {
      return leased;
    }
    return this.execute(ctx, leased.value, input.signal);
  }

  async resume(
    ctx: UseCaseContext,
    input: { readonly runId: string; readonly holder: string; readonly signal?: AbortSignal },
  ): Promise<Result<DreamRunRow>> {
    const existing = await this.load(ctx, input.runId);
    if (!existing.ok) {
      return existing;
    }
    const status = existing.value.status;
    if (status === 'completed' || status === 'budget_stopped') {
      return err(appError('conflict', 'dream run is not resumable', { status }));
    }
    const allowed = await this.preflight(existing.value.mode);
    if (!allowed.ok) {
      return allowed;
    }
    const leased = await this.lease(ctx, {
      holder: input.holder,
      mode: existing.value.mode,
      scope: existing.value.scope,
      stagesPlanned: existing.value.stagesPlanned,
      resumeRunId: existing.value.id,
    });
    if (!leased.ok) {
      return leased;
    }
    return this.execute(ctx, leased.value, input.signal);
  }

  async pause(ctx: UseCaseContext, runId: string): Promise<Result<void>> {
    const row = await this.load(ctx, runId);
    if (!row.ok) {
      return row;
    }
    if (row.value.status !== 'running') {
      return err(appError('precondition_failed', 'only a running dream run can pause'));
    }
    return runOrRollback(this.deps.uow, (tx) =>
      this.ports.runs.setStatus(tx, {
        runId,
        epoch: row.value.leaseEpoch,
        status: 'paused',
      }),
    );
  }

  async status(ctx: UseCaseContext, runId: string): Promise<Result<DreamRunStatusView>> {
    const row = await this.load(ctx, runId);
    if (!row.ok) {
      return row;
    }
    const checkpoint = await this.deps.uow.read((tx) =>
      this.ports.runs.latestCheckpoint(tx, runId),
    );
    if (!checkpoint.ok) {
      return checkpoint;
    }
    return ok({ run: row.value, checkpoint: checkpoint.value });
  }

  async list(ctx: UseCaseContext, limit: number): Promise<Result<readonly DreamRunRow[]>> {
    return this.deps.uow.read((tx) => this.ports.runs.list(tx, ctx.workspaceId, limit));
  }

  private plan(input: DreamRunInput): Result<readonly DreamStage[]> {
    if (input.mode !== 'manual' && input.depth !== 'full' && input.depth !== 'quick') {
      return err(appError('validation_failed', 'only a manual run can target a single stage'));
    }
    const mode = domainModeOf(input.mode, input.depth);
    const planned = planStages(
      mode,
      typeof input.depth === 'object' ? input.depth.stage : undefined,
    );
    if (!planned.ok) {
      return planned;
    }
    return ok(planned.value.filter(isDreamStage));
  }

  private async preflight(mode: DreamExecutionMode): Promise<Result<void>> {
    if (this.deps.toggles.mode('dream.enabled') === 'off') {
      return err(appError('toggle_off', 'dream cycle is disabled'));
    }
    if (mode === 'cloud_worker') {
      const enabled = await this.ports.cloudReplica.enabled();
      if (!enabled.ok) {
        return enabled;
      }
      if (!enabled.value) {
        return err(appError('toggle_off', 'the cloud replica is disabled'));
      }
    }
    if (mode === 'local_wake') {
      const host = await this.ports.host.snapshot();
      if (!host.ok) {
        return host;
      }
      if (!hostPassesBootGuard(host.value)) {
        return err(
          appError('precondition_failed', 'the machine has not settled after waking', {
            reason: 'boot_guard',
          }),
        );
      }
    }
    return ok(undefined);
  }

  private async hasEarlierCheckpoint(ctx: UseCaseContext, stage: number): Promise<Result<boolean>> {
    return this.deps.uow.read(async (tx) => {
      const newest = await this.ports.runs.list(tx, ctx.workspaceId, 1);
      if (!newest.ok) {
        return newest;
      }
      const previous = newest.value[0];
      if (previous === undefined) {
        return ok(false);
      }
      const checkpoint = await this.ports.runs.latestCheckpoint(tx, previous.id);
      if (!checkpoint.ok) {
        return checkpoint;
      }
      return ok(checkpoint.value !== null && checkpoint.value.stage >= stage - 1);
    });
  }

  private async load(ctx: UseCaseContext, runId: string): Promise<Result<DreamRunRow>> {
    const row = await this.deps.uow.read((tx) => this.ports.runs.get(tx, runId));
    if (!row.ok) {
      return row;
    }
    if (row.value === null || row.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'dream run not found'));
    }
    return ok(row.value);
  }

  private async lease(
    ctx: UseCaseContext,
    input: {
      readonly holder: string;
      readonly mode: DreamExecutionMode;
      readonly scope: string | null;
      readonly stagesPlanned: readonly DreamStage[];
      readonly resumeRunId: string | null;
    },
  ): Promise<Result<DreamRunRow>> {
    const leased = await runOrRollback(this.deps.uow, async (tx) => {
      const row = await this.ports.runs.acquireLease(tx, {
        workspaceId: ctx.workspaceId,
        holder: input.holder,
        mode: input.mode,
        scope: input.scope,
        stagesPlanned: input.stagesPlanned,
        resumeRunId: input.resumeRunId,
        ttlMs: DREAM_LEASE_TTL_MS,
        now: toIso(this.deps.clock.now()),
      });
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(
          appError('conflict', 'another dream run holds the lease', { reason: 'dream_run_active' }),
        );
      }
      if (row.value.status !== 'running') {
        const marked = await this.ports.runs.setStatus(tx, {
          runId: row.value.id,
          epoch: row.value.leaseEpoch,
          status: 'running',
        });
        if (!marked.ok) {
          return marked;
        }
      }
      return ok({ ...row.value, status: 'running' as const });
    });
    if (leased.ok) {
      this.sessionStartMs.set(leased.value, this.deps.clock.now().getTime());
    }
    return leased;
  }

  private activeMsOf(row: DreamRunRow): number {
    const started = this.sessionStartMs.get(row) ?? this.deps.clock.now().getTime();
    return row.activeMs + Math.max(0, this.deps.clock.now().getTime() - started);
  }

  private async execute(
    ctx: UseCaseContext,
    row: DreamRunRow,
    signal: AbortSignal | undefined,
  ): Promise<Result<DreamRunRow>> {
    const latest = await this.deps.uow.read((tx) => this.ports.runs.latestCheckpoint(tx, row.id));
    if (!latest.ok) {
      return latest;
    }
    const checkpoint = latest.value;
    let index = 0;
    if (checkpoint !== null) {
      const at = row.stagesPlanned.indexOf(checkpoint.stage);
      index = at < 0 ? 0 : BATCHED_STAGES.includes(checkpoint.stage) ? at : at + 1;
    }
    const first = row.stagesPlanned[index];
    if (first === undefined) {
      return this.finish(ctx, row);
    }
    let state = runStateOf(row, first);
    for (const stage of row.stagesPlanned.slice(index)) {
      const result = await this.runStage(ctx, row, stage, signal);
      if (!result.ok) {
        return this.abort(row, result.error);
      }
      if (result.value === 'stopped') {
        return this.current(row);
      }
      const advanced = transitionDreamRun(state, { kind: 'stage_completed', stage });
      if (!advanced.ok) {
        return this.abort(row, advanced.error);
      }
      state = advanced.value;
    }
    return this.finish(ctx, row);
  }

  private async abort(row: DreamRunRow, failure: AppError): Promise<Result<DreamRunRow>> {
    if (failure.code !== 'conflict') {
      await this.deps.uow.run((tx) =>
        this.ports.runs.setStatus(tx, {
          runId: row.id,
          epoch: row.leaseEpoch,
          status: 'failed',
        }),
      );
    }
    this.deps.logger.warn('dream_run_stopped', { runId: row.id, code: failure.code });
    return err(failure);
  }

  private async current(row: DreamRunRow): Promise<Result<DreamRunRow>> {
    const reloaded = await this.deps.uow.read((tx) => this.ports.runs.get(tx, row.id));
    if (!reloaded.ok) {
      return reloaded;
    }
    return reloaded.value === null
      ? err(appError('not_found', 'dream run not found'))
      : ok(reloaded.value);
  }

  private async finish(ctx: UseCaseContext, row: DreamRunRow): Promise<Result<DreamRunRow>> {
    const completed = await runOrRollback(this.deps.uow, async (tx) => {
      const marked = await this.ports.runs.setStatus(tx, {
        runId: row.id,
        epoch: row.leaseEpoch,
        status: 'completed',
      });
      if (!marked.ok) {
        return marked;
      }
      await this.deps.events.append(tx, [this.completedEvent(ctx, row, 'completed')]);
      return ok(undefined);
    });
    if (!completed.ok) {
      return this.abort(row, completed.error);
    }
    return this.current(row);
  }

  private completedEvent(
    ctx: UseCaseContext,
    row: DreamRunRow,
    status: 'completed' | 'budget_stopped',
  ): ReturnType<typeof createEvent> {
    return createEvent(
      {
        type: 'dream.completed',
        aggregate: 'dream_run',
        aggregateId: row.id,
        payload: {
          dreamRunId: row.id,
          status,
          deferred: 0,
          questionCount: 0,
          shadow: false,
          artifacts: [],
        },
        actor: ctx.actor,
      },
      this.deps.clock,
    );
  }

  private async stop(
    ctx: UseCaseContext,
    row: DreamRunRow,
    status: DreamRunStatus,
  ): Promise<Result<'stopped'>> {
    const marked = await runOrRollback(this.deps.uow, async (tx) => {
      const set = await this.ports.runs.setStatus(tx, {
        runId: row.id,
        epoch: row.leaseEpoch,
        status,
      });
      if (!set.ok) {
        return set;
      }
      if (status === 'budget_stopped') {
        await this.deps.events.append(tx, [this.completedEvent(ctx, row, status)]);
      }
      return ok(undefined);
    });
    if (!marked.ok) {
      return marked;
    }
    return ok('stopped');
  }

  private async gate(
    ctx: UseCaseContext,
    row: DreamRunRow,
    stage: DreamStage,
    signal: AbortSignal | undefined,
  ): Promise<Result<'go' | 'stopped'>> {
    if (signal?.aborted === true) {
      return this.stop(ctx, row, 'paused');
    }
    const renewed = await runOrRollback(this.deps.uow, (tx) =>
      this.ports.runs.renewLease(tx, {
        runId: row.id,
        holder: row.leaseHolder,
        epoch: row.leaseEpoch,
        activeMs: this.activeMsOf(row),
        now: toIso(this.deps.clock.now()),
        ttlMs: DREAM_LEASE_TTL_MS,
      }),
    );
    if (!renewed.ok) {
      return renewed;
    }
    if (!renewed.value) {
      return err(appError('conflict', 'the lease epoch moved on', { reason: 'lease_lost' }));
    }
    const stored = await this.current(row);
    if (!stored.ok) {
      return stored;
    }
    if (stored.value.status === 'paused') {
      return ok('stopped');
    }
    const budget = await this.budgetExhausted(row);
    if (!budget.ok) {
      return budget;
    }
    if (budget.value) {
      return this.stop(ctx, row, 'budget_stopped');
    }
    if (row.mode === 'local_wake' && IDLE_STAGES.includes(stage)) {
      const host = await this.ports.host.snapshot();
      if (!host.ok) {
        return host;
      }
      if (!host.value.onAc || host.value.userIdleMs < IDLE_BATCH_MIN_IDLE_MS) {
        return this.stop(ctx, row, 'paused');
      }
    }
    return ok('go');
  }

  private async budgetExhausted(row: DreamRunRow): Promise<Result<boolean>> {
    const elapsedMinutes = this.activeMsOf(row) / MS_PER_MINUTE;
    if (elapsedMinutes >= DEFAULT_DREAM_RUN_BUDGET.minutes) {
      return ok(true);
    }
    const spent = await this.ports.spend.spentUsd(row.id);
    if (!spent.ok) {
      return spent;
    }
    return ok(spent.value >= DEFAULT_DREAM_RUN_BUDGET.usd);
  }

  private async runStage(
    ctx: UseCaseContext,
    row: DreamRunRow,
    stage: DreamStage,
    signal: AbortSignal | undefined,
  ): Promise<Result<'done' | 'stopped'>> {
    if (BATCHED_STAGES.includes(stage)) {
      return this.runBatchedStage(ctx, row, stage, signal);
    }
    const gate = await this.gate(ctx, row, stage, signal);
    if (!gate.ok) {
      return gate;
    }
    if (gate.value === 'stopped') {
      return ok('stopped');
    }
    const output = await this.stageHandler(ctx, row, stage);
    if (!output.ok) {
      return output;
    }
    const committed = await this.commitBatch(ctx, row, {
      stage,
      batchIndex: 0,
      lastSourceId: null,
      stageOutputHash: output.value.outputHash,
      output: output.value,
    });
    if (!committed.ok) {
      return committed;
    }
    return ok('done');
  }

  private stageHandler(
    ctx: UseCaseContext,
    row: DreamRunRow,
    stage: DreamStage,
  ): Promise<Result<StageOutput>> {
    switch (stage) {
      case 1:
        return this.core.snapshot(ctx, row);
      case 2:
        return this.core.lintAndCluster(ctx, row);
      case 6:
        return this.core.replayAndVerifySummaries(ctx, row);
      case 7:
        return this.core.morningTriage(ctx, row);
      case 3:
      case 4:
      case 5:
        return Promise.resolve(
          err(appError('invariant_violated', 'batched stages run through the batch loop')),
        );
    }
  }

  private batchHandler(
    ctx: UseCaseContext,
    row: DreamRunRow,
    stage: DreamStage,
    batch: readonly EpisodeRef[],
  ): Promise<Result<StageOutput>> {
    switch (stage) {
      case 3:
        return this.core.recurrence(ctx, row, batch);
      case 4:
        return this.core.extractAndMerge(ctx, row, batch);
      case 5:
        return this.core.classifyAndContradict(ctx, row, batch);
      case 1:
      case 2:
      case 6:
      case 7:
        return Promise.resolve(
          err(appError('invariant_violated', 'only the batched stages take an episode batch')),
        );
    }
  }

  private async runBatchedStage(
    ctx: UseCaseContext,
    row: DreamRunRow,
    stage: DreamStage,
    signal: AbortSignal | undefined,
  ): Promise<Result<'done' | 'stopped'>> {
    const latest = await this.deps.uow.read((tx) => this.ports.runs.latestCheckpoint(tx, row.id));
    if (!latest.ok) {
      return latest;
    }
    const prior = latest.value !== null && latest.value.stage === stage ? latest.value : null;
    const point = nextResumePoint(
      prior === null
        ? []
        : [
            {
              stage: prior.stage,
              lastSourceId: prior.lastSourceId,
              stageOutputHash: prior.stageOutputHash,
              leaseEpoch: prior.leaseEpoch,
              batchIndex: prior.batchIndex,
            },
          ],
      stage,
    );
    let after = point.afterSourceId;
    let batchIndex = point.nextBatchIndex;
    let chain = prior === null ? '' : prior.stageOutputHash;
    for (;;) {
      const gate = await this.gate(ctx, row, stage, signal);
      if (!gate.ok) {
        return gate;
      }
      if (gate.value === 'stopped') {
        return ok('stopped');
      }
      const cursorAfter = after;
      const batch = await this.deps.uow.read((tx) =>
        this.ports.cursor.unconsolidated(tx, {
          workspaceId: ctx.workspaceId,
          afterSourceId: cursorAfter,
          limit: DREAM_MICRO_BATCH,
        }),
      );
      if (!batch.ok) {
        return batch;
      }
      const last = batch.value[batch.value.length - 1];
      if (last === undefined) {
        return ok('done');
      }
      const output = await this.batchHandler(ctx, row, stage, batch.value);
      if (!output.ok) {
        return output;
      }
      chain = sha256Hex(`${chain}:${output.value.outputHash}`);
      const committed = await this.commitBatch(ctx, row, {
        stage,
        batchIndex,
        lastSourceId: last.sourceId,
        stageOutputHash: chain,
        output: output.value,
      });
      if (!committed.ok) {
        return committed;
      }
      after = last.sourceId;
      batchIndex += 1;
    }
  }

  private toCandidate(ctx: UseCaseContext, draft: ProposalDraft): ProposalCandidate {
    const originKey = draft.originKeys[0] ?? '';
    return {
      origin: { key: originKey },
      proposal: {
        id: this.deps.ids.next(),
        workspaceId: ctx.workspaceId,
        kind: draft.kind,
        op: draft.op,
        target: draft.target,
        baseRev: draft.baseRev,
        payload: draft.payload,
        payloadHash: hashPayload(draft.payload),
        authorityClass: draft.authorityClass,
        validation: {
          schemaOk: true,
          citationSpansOk: true,
          classificationOk: true,
          scopeOk: true,
          flags: [],
        },
        riskClass: draft.riskClass,
        adaptationLocus: 'external-state',
        version: 1,
        supersedesProposalId: null,
        flags: [...draft.flags],
        originKeys: [...draft.originKeys],
      },
    };
  }

  private async prepareBatch(
    ctx: UseCaseContext,
    drafts: readonly ProposalDraft[],
  ): Promise<Result<PreparedBatch>> {
    const ready: PreparedProposal[] = [];
    const discarded: { originKey: string; reasons: readonly string[] }[] = [];
    for (const draft of drafts) {
      const prepared = await this.ports.pipeline.prepare(ctx, this.toCandidate(ctx, draft));
      if (!prepared.ok) {
        return prepared;
      }
      switch (prepared.value.status) {
        case 'ready':
          ready.push(prepared.value.prepared);
          break;
        case 'discarded':
          discarded.push({
            originKey: prepared.value.originKey,
            reasons: prepared.value.reasons,
          });
          break;
        case 'noop':
          break;
      }
    }
    return ok({ ready, discarded });
  }

  /**
   * One transaction: the fenced checkpoint, the batch's proposals, the consolidation stamps and
   * the checkpoint event. A stale epoch fails the checkpoint and rolls everything back.
   */
  private async commitBatch(
    ctx: UseCaseContext,
    row: DreamRunRow,
    input: {
      readonly stage: DreamStage;
      readonly batchIndex: number;
      readonly lastSourceId: string | null;
      readonly stageOutputHash: string;
      readonly output: StageOutput;
    },
  ): Promise<Result<void>> {
    const cloud = row.mode === 'cloud_worker';
    if (cloud && !cloudWriteAllowed(PROPOSAL_TARGET)) {
      return err(appError('invariant_violated', 'a cloud worker writes proposals only'));
    }
    const checkpoint: StageCheckpoint = {
      runId: row.id,
      stage: input.stage,
      batchIndex: input.batchIndex,
      lastSourceId: input.lastSourceId,
      stageOutputHash: input.stageOutputHash,
      leaseEpoch: row.leaseEpoch,
    };
    const fenced = assertFencedCommit(runStateOf(row, input.stage), checkpoint, row.leaseEpoch);
    if (!fenced.ok) {
      return fenced;
    }
    const prepared = await this.prepareBatch(ctx, input.output.proposals);
    if (!prepared.ok) {
      return prepared;
    }
    return runOrRollback(this.deps.uow, async (tx: Tx) => {
      const committed = await this.ports.runs.commitCheckpoint(tx, checkpoint);
      if (!committed.ok) {
        return committed;
      }
      for (const proposal of prepared.value.ready) {
        const staged = await this.ports.pipeline.stageInTx(tx, ctx, proposal);
        if (!staged.ok) {
          return staged;
        }
      }
      for (const dropped of prepared.value.discarded) {
        const recorded = await this.ports.pipeline.discardInTx(tx, ctx, dropped);
        if (!recorded.ok) {
          return recorded;
        }
      }
      if (!cloud && input.output.consolidated.length > 0) {
        const stamped = await this.ports.cursor.markConsolidated(tx, {
          sourceIds: input.output.consolidated,
          runId: row.id,
          at: toIso(this.deps.clock.now()),
        });
        if (!stamped.ok) {
          return stamped;
        }
      }
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'dream.stage_checkpointed',
            aggregate: 'dream_run',
            aggregateId: row.id,
            payload: {
              workspaceId: ctx.workspaceId,
              dreamRunId: row.id,
              stage: input.stage,
              lastSourceId: input.lastSourceId,
              outputHash: input.stageOutputHash,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok(undefined);
    });
  }
}
