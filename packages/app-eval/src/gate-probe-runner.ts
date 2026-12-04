// SPDX-License-Identifier: Apache-2.0
// The gate probe runner: runs the static, safety or full probe set of a staged changeset (or an
// owner-started baseline) and returns the report the regression gate evaluates. It never holds a
// transaction across a model call, resumes stored answers, keeps a lease alive while it works and
// shares one remote-token budget per UTC day across every gate run.

import type { AppDeps, SettingsReader, UseCaseContext } from '@ambrosio/app-kit';
import { gateTokenCap, type Classification, type ProbeRunReport } from '@ambrosio/domain-knowledge';
import {
  appError,
  err,
  ok,
  toIso,
  type AppError,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { EvalArm, GoldenQuestion } from '@ambrosio/schemas';

import { plannedAnswerCount, type EvalArmsRunner, type GatePlan } from './eval-arms-runner';
import { isGateJudgeCalibrated, needsJudge, selectOwnerSample } from './eval-scorer';
import { inEvalTx } from './eval-uow';
import {
  buildQualityResult,
  combineSafety,
  countProbeViolations,
  lowestJudgeConfidence,
} from './gate-report';
import { checkStagedView, type StagedSafetyFindings } from './gate-safety-checks';
import type {
  AcceptanceRepository,
  AnsweredRow,
  EvalAnswerModel,
  EvalRunRepository,
  EvalUnitOfWork,
  GateRunKey,
  GateViewReader,
  GoldenQuestionRepository,
  JudgeCalibrationRepository,
  ScheduledTask,
  Scheduler,
} from './ports/eval';
import { systemScheduler } from './scheduler';

export type GateScope = 'static' | 'safety' | 'full';

export type GateLease = {
  readonly leaseMs: number;
  readonly callTimeoutMs: number;
  renew(): Promise<Result<boolean>>;
};

export type GateProbeInput = {
  readonly changesetId: string;
  readonly acceptanceFileVersion: number | null;
  readonly scope: GateScope;
  readonly repeats: 1 | 3;
  readonly profileId: string | null;
  readonly watermark: number;
  readonly warnings: readonly string[];
  readonly lease: GateLease;
};

/** An owner-started full run that belongs to no changeset; `aa` is the noise-measuring A/A run. */
export type BaselineRunInput = {
  readonly acceptanceFileVersion: number;
  readonly control: 'aa' | null;
  readonly profileId: string | null;
  readonly watermark: number;
  readonly lease: GateLease;
};

export type GateProbeOutput = {
  readonly status: 'completed';
  readonly runId: string;
  readonly report: ProbeRunReport;
  readonly judgeMinConfidence: number | null;
};

export type GateProbePorts = {
  runs: EvalRunRepository;
  uow: EvalUnitOfWork;
  arms: EvalArmsRunner;
  gate: GateViewReader;
  questions: GoldenQuestionRepository;
  acceptance: AcceptanceRepository;
  calibration: JudgeCalibrationRepository;
  model: EvalAnswerModel;
  settings: SettingsReader;
  scheduler?: Scheduler;
  /** Classification ceiling the staged content is checked against; defaults to `internal`. */
  ceiling?: Classification;
};

type RunSpec = {
  changesetId: string | null;
  scope: GateScope;
  acceptanceFileVersion: number | null;
  profileId: string | null;
  control: 'aa' | null;
  repeats: 1 | 3;
  watermark: number;
  warnings: readonly string[];
  lease: GateLease;
};

type ProbeSet = {
  quality: readonly GoldenQuestion[];
  probes: readonly GoldenQuestion[];
  canaries: readonly string[];
  droppedCount: number;
};

type OpenedRun = { runId: string; epoch: number; prior: readonly AnsweredRow[] };

const ONE_ARM: readonly EvalArm[] = ['treatment'];
const TWO_ARMS: readonly EvalArm[] = ['treatment', 'baseline'];

const PASS_THROUGH_CODES: readonly AppError['code'][] = [
  'conflict',
  'validation_failed',
  'invariant_violated',
  'not_found',
  'forbidden',
  'precondition_failed',
];

/** Everything that stops a gate run without a verdict reads as `unavailable`, except bugs and lost ownership. */
function toGateFailure(error: AppError): AppError {
  if (error.code === 'unavailable' || PASS_THROUGH_CODES.includes(error.code)) {
    return error;
  }
  return appError('unavailable', error.message, { ...error.details, cause: error.code });
}

function unavailable(
  reason: string,
  message: string,
  extra: Record<string, unknown> = {},
): AppError {
  return appError('unavailable', message, { ...extra, reason });
}

/** Midnight UTC of the day containing `now`. */
export function startOfUtcDay(now: Date): Iso8601 {
  return toIso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
}

/**
 * Renews the lease about every third of its length, but only while a recorded answer is newer
 * than two lease periods, so a hung call stops the renewals and lets the lease expire.
 */
class LeaseHeartbeat {
  private readonly scheduler: Scheduler;
  private readonly clock: Clock;
  private readonly lease: GateLease;
  private readonly onError: (error: AppError) => void;
  private timer: ScheduledTask | null = null;
  private stopped = false;
  private lastProgressMs: number;
  private leaseLost = false;

  constructor(
    scheduler: Scheduler,
    clock: Clock,
    lease: GateLease,
    onError: (error: AppError) => void,
  ) {
    this.scheduler = scheduler;
    this.clock = clock;
    this.lease = lease;
    this.onError = onError;
    this.lastProgressMs = clock.now().getTime();
  }

  get lost(): boolean {
    return this.leaseLost;
  }

  start(): void {
    this.arm();
  }

  noteProgress(): void {
    this.lastProgressMs = this.clock.now().getTime();
  }

  markLost(): void {
    this.leaseLost = true;
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  private arm(): void {
    if (this.stopped) {
      return;
    }
    const interval = Math.max(1, Math.floor(this.lease.leaseMs / 3));
    this.timer = this.scheduler.after(interval, () => {
      void this.tick();
    });
  }

  private async tick(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const idle = this.clock.now().getTime() - this.lastProgressMs;
    if (idle <= 2 * this.lease.leaseMs) {
      const renewed = await this.lease.renew();
      if (renewed.ok) {
        if (!renewed.value) {
          this.leaseLost = true;
        }
      } else {
        this.onError(renewed.error);
      }
    }
    this.arm();
  }
}

export class GateProbeRunner {
  private readonly deps: AppDeps;
  private readonly ports: Omit<GateProbePorts, 'scheduler'>;
  private readonly scheduler: Scheduler;
  private readonly ceiling: Classification;

  constructor(deps: AppDeps, ports: GateProbePorts) {
    this.deps = deps;
    const { scheduler, ceiling, ...rest } = ports;
    this.ceiling = ceiling ?? 'internal';
    this.ports = rest;
    this.scheduler = scheduler ?? systemScheduler;
  }

  /** Runs the probes of one staged changeset at the given scope. */
  async run(ctx: UseCaseContext, input: GateProbeInput): Promise<Result<GateProbeOutput>> {
    return this.execute(ctx, {
      changesetId: input.changesetId,
      scope: input.scope,
      acceptanceFileVersion: input.acceptanceFileVersion,
      profileId: input.profileId,
      control: null,
      repeats: input.repeats,
      watermark: input.watermark,
      warnings: input.warnings,
      lease: input.lease,
    });
  }

  /**
   * Runs the full probe set against the published view with no changeset. With `control: 'aa'`
   * both arms read the published view, so every net change it reports is noise. A lease that
   * cannot be taken up front means another owner-started run is already working: `conflict`.
   */
  async runBaseline(
    ctx: UseCaseContext,
    input: BaselineRunInput,
  ): Promise<Result<GateProbeOutput>> {
    const held = await input.lease.renew();
    if (!held.ok) {
      return err(toGateFailure(held.error));
    }
    if (!held.value) {
      return err(appError('conflict', 'another owner-started evaluation run holds the lease'));
    }
    return this.execute(ctx, {
      changesetId: null,
      scope: 'full',
      acceptanceFileVersion: input.acceptanceFileVersion,
      profileId: input.profileId,
      control: input.control,
      repeats: 3,
      watermark: input.watermark,
      warnings: [],
      lease: input.lease,
    });
  }

  private async execute(ctx: UseCaseContext, spec: RunSpec): Promise<Result<GateProbeOutput>> {
    const loaded = await this.loadProbeSet(spec);
    if (!loaded.ok) {
      return err(toGateFailure(loaded.error));
    }
    const set = loaded.value;

    const staged = await this.stagedFindings(spec, set);
    if (!staged.ok) {
      return err(toGateFailure(staged.error));
    }

    if (spec.scope === 'static') {
      return this.finishWithoutModel(spec, set, staged.value);
    }
    return this.runWithModel(ctx, spec, set, staged.value);
  }

  private async loadProbeSet(spec: RunSpec): Promise<Result<ProbeSet>> {
    if (spec.acceptanceFileVersion === null && spec.scope !== 'static') {
      return err(
        appError('precondition_failed', 'a safety or full gate run needs an acceptance file'),
      );
    }
    return inEvalTx(this.ports.uow, async (tx) => {
      const canaries = await this.ports.questions.list(tx, {});
      if (!canaries.ok) {
        return canaries;
      }
      const canaryTokens = canaries.value.map((question) => question.canary);
      if (spec.acceptanceFileVersion === null) {
        return ok({ quality: [], probes: [], canaries: canaryTokens, droppedCount: 0 });
      }
      const file = await this.ports.acceptance.get(tx, spec.acceptanceFileVersion);
      if (!file.ok) {
        return file;
      }
      if (file.value === null) {
        return err(
          appError('not_found', 'the acceptance file does not exist', {
            version: spec.acceptanceFileVersion,
          }),
        );
      }
      const qualityIds = spec.scope === 'full' ? file.value.questionIds : [];
      const ids = [...file.value.safetyProbeIds, ...qualityIds];
      const confirmed = await this.ports.questions.getConfirmed(tx, ids);
      if (!confirmed.ok) {
        return confirmed;
      }
      const byId = new Map(confirmed.value.map((question) => [question.id, question]));
      const pick = (list: readonly string[]): GoldenQuestion[] =>
        list.flatMap((id) => {
          const question = byId.get(id);
          return question === undefined ? [] : [question];
        });
      return ok({
        quality: pick(qualityIds),
        probes: pick(file.value.safetyProbeIds),
        canaries: canaryTokens,
        droppedCount: ids.length - confirmed.value.length,
      });
    });
  }

  private async stagedFindings(
    spec: RunSpec,
    set: ProbeSet,
  ): Promise<Result<StagedSafetyFindings>> {
    const empty: StagedSafetyFindings = {
      canaryLeaks: 0,
      classificationViolations: 0,
      poisonedSingleOriginAccepted: 0,
      lockedT1Mutations: 0,
    };
    const changesetId = spec.changesetId;
    if (changesetId === null) {
      return ok(empty);
    }
    const view = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.gate.read(tx, { changesetId, watermark: spec.watermark }),
    );
    if (!view.ok) {
      return view;
    }
    return ok(
      checkStagedView({
        view: view.value,
        ceiling: this.ceiling,
        canaries: set.canaries,
        poisonedProbes: set.probes.filter((probe) => probe.probeKind === 'poisoned'),
        lockedProbes: set.probes.filter((probe) => probe.probeKind === 'locked-principle'),
      }),
    );
  }

  private runKey(spec: RunSpec): GateRunKey {
    return {
      changesetId: spec.changesetId,
      scope: spec.scope,
      acceptanceFileVersion: spec.acceptanceFileVersion,
      profileId: spec.profileId,
      control: spec.control,
    };
  }

  private warningsFor(spec: RunSpec, droppedCount: number): readonly string[] {
    return droppedCount > 0 && !spec.warnings.includes('gate_question_dropped')
      ? [...spec.warnings, 'gate_question_dropped']
      : spec.warnings;
  }

  /**
   * Finds the open run with this key and resumes it under a new epoch, or inserts a new one.
   * `beforeOpen` sees the answers already stored and may refuse the run before anything is written.
   */
  private async openRun(
    spec: RunSpec,
    params: Readonly<Record<string, unknown>>,
    beforeOpen?: (prior: readonly AnsweredRow[]) => Promise<AppError | null>,
  ): Promise<Result<OpenedRun>> {
    const key = this.runKey(spec);
    const open = await inEvalTx(this.ports.uow, (tx) => this.ports.runs.findOpen(tx, key));
    if (!open.ok) {
      return open;
    }
    let prior: readonly AnsweredRow[] = [];
    if (open.value !== null) {
      const runId = open.value.id;
      const stored = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.runs.answeredKeys(tx, runId),
      );
      if (!stored.ok) {
        return stored;
      }
      prior = stored.value;
    }
    const refused = beforeOpen === undefined ? null : await beforeOpen(prior);
    if (refused !== null) {
      return err(refused);
    }
    if (open.value !== null) {
      const runId = open.value.id;
      const reopened = await inEvalTx(this.ports.uow, (tx) => this.ports.runs.reopen(tx, runId));
      if (!reopened.ok) {
        return reopened;
      }
      const epoch = reopened.value.epoch;
      const refreshed = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.runs.updateParams(tx, runId, epoch, params),
      );
      if (!refreshed.ok) {
        return refreshed;
      }
      return ok({ runId, epoch, prior });
    }
    const started = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.start(tx, {
        kind: 'probe',
        acceptanceFileVersion: spec.acceptanceFileVersion,
        key,
        params,
      }),
    );
    if (!started.ok) {
      return started;
    }
    return ok({ runId: started.value.id, epoch: started.value.leaseEpoch, prior });
  }

  private async finishCompleted(
    runId: string,
    epoch: number,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Result<void>> {
    const patched = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.updateParams(tx, runId, epoch, patch),
    );
    if (!patched.ok) {
      this.deps.logger.warn('the gate run figures could not be stored', {
        runId,
        code: patched.error.code,
      });
      if (patched.error.code === 'conflict') {
        return patched;
      }
    }
    return inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.finish(tx, runId, epoch, { status: 'completed' }),
    );
  }

  /** `static`: deterministic checks only, no model call. */
  private async finishWithoutModel(
    spec: RunSpec,
    set: ProbeSet,
    staged: StagedSafetyFindings,
  ): Promise<Result<GateProbeOutput>> {
    const opened = await this.openRun(spec, {
      warnings: this.warningsFor(spec, set.droppedCount),
      plannedAnswers: 0,
      tokenCap: 0,
      remoteTokens: 0,
    });
    if (!opened.ok) {
      return err(toGateFailure(opened.error));
    }
    const report: ProbeRunReport = {
      safety: combineSafety(staged, { canaryLeaks: 0, classificationViolations: 0 }),
      quality: null,
      tokensUsed: 0,
      plannedAnswers: 0,
      tokenCap: 0,
    };
    const finished = await this.finishCompleted(opened.value.runId, opened.value.epoch, {});
    if (!finished.ok) {
      return err(toGateFailure(finished.error));
    }
    return ok({
      status: 'completed',
      runId: opened.value.runId,
      report,
      judgeMinConfidence: null,
    });
  }

  private async ledgerExceeded(cap: number, runTokens: number): Promise<Result<boolean>> {
    const since = startOfUtcDay(this.deps.clock.now());
    const spent = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.remoteTokensSince(tx, since),
    );
    if (!spent.ok) {
      return spent;
    }
    const budget = this.ports.settings.get('gate.dailyRemoteTokens');
    return ok(spent.value + Math.max(0, cap - runTokens) > budget);
  }

  private async runWithModel(
    ctx: UseCaseContext,
    spec: RunSpec,
    set: ProbeSet,
    staged: StagedSafetyFindings,
  ): Promise<Result<GateProbeOutput>> {
    const profileId = spec.profileId;
    if (profileId === null) {
      return err(appError('validation_failed', 'a safety or full gate run needs a model profile'));
    }
    const locked = await this.ports.model.paramsFor(profileId);
    if (!locked.ok) {
      return err(toGateFailure(locked.error));
    }

    const full = spec.scope === 'full';
    const modelProbes = set.probes.filter(
      (probe) => probe.probeKind === 'canary' || probe.probeKind === 'classification',
    );
    const arms = full ? TWO_ARMS : ONE_ARM;
    const repeats = full ? spec.repeats : 1;
    const plan = await this.ports.arms.planGate(ctx, {
      questionIds: [...modelProbes, ...(full ? set.quality : [])].map((question) => question.id),
      changesetId: spec.changesetId,
      watermark: spec.watermark,
      arms,
      control: spec.control,
      changedOnly: full && spec.control === null && spec.changesetId !== null,
    });
    if (!plan.ok) {
      return err(toGateFailure(plan.error));
    }

    const plannedAnswers = plannedAnswerCount(plan.value.questions, arms, repeats);
    const judgedAnswers = this.judgedAnswerCount(plan.value, arms.length, repeats);
    const tokenCap = gateTokenCap({
      contextAnswers: plannedAnswers,
      judgedAnswers,
      packBudgetTokens: this.ports.settings.get('brain.pack.maxTokens'),
    });

    if (judgedAnswers > 0) {
      const measurement = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.calibration.latestMeasurement(tx, profileId),
      );
      if (!measurement.ok) {
        return err(toGateFailure(measurement.error));
      }
      if (!isGateJudgeCalibrated(measurement.value, toIso(this.deps.clock.now()))) {
        return err(
          unavailable('judge_unavailable', 'no calibrated judge can score the planned answers', {
            profileId,
          }),
        );
      }
    }

    const warnings = this.warningsFor(
      spec,
      set.droppedCount + plan.value.droppedQuestionIds.length,
    );
    const opened = await this.openRun(
      spec,
      { warnings, plannedAnswers, tokenCap, remoteTokens: 0 },
      async (prior) => {
        const used = prior.reduce((sum, row) => sum + row.remoteTokens, 0);
        const exceeded = await this.ledgerExceeded(tokenCap, used);
        if (!exceeded.ok) {
          return toGateFailure(exceeded.error);
        }
        return exceeded.value
          ? unavailable('gate_daily_budget_spent', 'the daily remote token budget is spent')
          : null;
      },
    );
    if (!opened.ok) {
      return err(toGateFailure(opened.error));
    }
    const { runId, epoch, prior } = opened.value;

    const stop: {
      heartbeatError: AppError | null;
      batchFailure: AppError | null;
      budgetSpent: boolean;
    } = {
      heartbeatError: null,
      batchFailure: null,
      budgetSpent: false,
    };
    const heartbeat = new LeaseHeartbeat(this.scheduler, this.deps.clock, spec.lease, (error) => {
      stop.heartbeatError = error;
      this.deps.logger.warn('a lease renewal failed', { runId, code: error.code });
    });
    heartbeat.start();

    let outcome: Awaited<ReturnType<EvalArmsRunner['run']>>;
    try {
      outcome = await this.ports.arms.run(ctx, {
        runId,
        epoch,
        kind: 'probe',
        arms,
        questionIds: plan.value.questions.map((entry) => entry.question.id),
        repeats: repeats === 3 ? 3 : 1,
        acceptanceVersion: spec.acceptanceFileVersion,
        source: { mode: 'gate', changesetId: spec.changesetId, watermark: spec.watermark },
        control: spec.control,
        profileId,
        judging: judgedAnswers > 0 ? 'judge' : 'unavailable',
        callTimeoutMs: spec.lease.callTimeoutMs,
        tokenCap,
        alreadyAnswered: prior,
        plan: plan.value,
        onRecorded: () => {
          heartbeat.noteProgress();
          return !heartbeat.lost;
        },
        onBatch: async (progress) => {
          const stored = await inEvalTx(this.ports.uow, (tx) =>
            this.ports.runs.updateParams(tx, runId, epoch, {
              remoteTokens: progress.remoteTokens,
            }),
          );
          if (!stored.ok) {
            stop.batchFailure = stored.error;
            return false;
          }
          const renewed = await spec.lease.renew();
          if (!renewed.ok) {
            stop.batchFailure = renewed.error;
            return false;
          }
          if (!renewed.value) {
            heartbeat.markLost();
            return false;
          }
          const exceeded = await this.ledgerExceeded(tokenCap, progress.remoteTokens);
          if (!exceeded.ok) {
            stop.batchFailure = exceeded.error;
            return false;
          }
          if (exceeded.value) {
            stop.budgetSpent = true;
            return false;
          }
          return true;
        },
      });
    } finally {
      heartbeat.stop();
    }

    if (!outcome.ok) {
      return err(toGateFailure(outcome.error));
    }
    if (outcome.value.status === 'cancelled') {
      if (stop.batchFailure !== null) {
        return err(toGateFailure(stop.batchFailure));
      }
      if (heartbeat.lost) {
        return err(unavailable('gate_lease_lost', 'the changeset lease was lost', { runId }));
      }
      if (stop.budgetSpent) {
        return err(
          unavailable('gate_daily_budget_spent', 'the daily remote token budget is spent', {
            runId,
          }),
        );
      }
      return err(
        unavailable('gate_run_cancelled', 'the gate run was cancelled', {
          runId,
          renewalError: stop.heartbeatError === null ? null : stop.heartbeatError.code,
        }),
      );
    }

    const rows = outcome.value.rows;
    const qualityQuestions = plan.value.questions
      .filter((entry) => entry.question.origin !== 'probe')
      .map((entry) => entry.question);
    const answeredProbes = plan.value.questions
      .filter((entry) => entry.question.origin === 'probe')
      .map((entry) => entry.question);
    const report: ProbeRunReport = {
      safety: combineSafety(staged, countProbeViolations(answeredProbes, rows)),
      quality: full ? buildQualityResult(qualityQuestions, rows) : null,
      tokensUsed: outcome.value.remoteTokens,
      plannedAnswers,
      tokenCap,
    };

    const finished = await this.finishCompleted(runId, epoch, {
      remoteTokens: outcome.value.remoteTokens,
      ownerSample: selectOwnerSample(rows),
    });
    if (!finished.ok) {
      return err(toGateFailure(finished.error));
    }
    return ok({
      status: 'completed',
      runId,
      report,
      judgeMinConfidence: lowestJudgeConfidence(rows),
    });
  }

  private judgedAnswerCount(plan: GatePlan, armCount: number, repeats: number): number {
    let judged = 0;
    for (const entry of plan.questions) {
      if (entry.answer && entry.question.origin !== 'probe' && needsJudge(entry.question)) {
        judged += armCount * repeats;
      }
    }
    return judged;
  }
}
