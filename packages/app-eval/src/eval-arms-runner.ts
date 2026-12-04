// SPDX-License-Identifier: Apache-2.0
// The arms runner: answers golden questions on up to six arms over a per-run sandbox (replay) or
// the gate views (gate), scores every answer, and records answers in short batches. No transaction
// is ever open across a model or judge call, and eval never emits proposals.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  canonicalJson,
  err,
  estimateTokens,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { Classification, EvalArm, EvalRunKind, GoldenQuestion } from '@ambrosio/schemas';

import type { EvalScorer } from './eval-scorer';
import { checkBudget, type JudgingMode, type ScoredEntry } from './eval-scorer';
import { inEvalTx } from './eval-uow';
import { detectQuestionLeakage } from './minhash-leakage';
import type {
  AnsweredRow,
  ArmContextPort,
  ArmItem,
  ContextPack,
  EvalAnswerModel,
  EvalAnswerRow,
  EvalRunRepository,
  EvalSandboxPort,
  EvalUnitOfWork,
  GateView,
  GoldSpan,
  GoldenQuestionRepository,
  LockedModelParams,
  PolicyBundleRef,
  QmdControlPort,
  SandboxHandle,
  Scheduler,
} from './ports/eval';
import { systemScheduler, withCallTimeout } from './scheduler';

/** Answers are written to the run in chunks of at most this many, so a crash loses little. */
export const ARMS_RECORD_CHUNK = 10;
/** The batch callback fires after every this many recorded answers. */
export const ARMS_BATCH_SIZE = 50;

export type ArmsRunSource =
  { mode: 'replay' } | { mode: 'gate'; changesetId: string | null; watermark: number };

export type ArmsProgress = { answered: number; remoteTokens: number };

export type ArmsRunBudget = { maxCostUsd: number; usdPerThousandTokens: number };

export type ArmsRunInput = {
  runId: string;
  epoch: number;
  kind: EvalRunKind;
  arms: readonly EvalArm[];
  questionIds: readonly string[];
  repeats: 1 | 3;
  acceptanceVersion: number | null;
  source: ArmsRunSource;
  /** `aa` makes the treatment arm read the published view as well; gate runs only. */
  control?: 'aa' | null;
  /** Called after each batch of 50 answers; `false` stops the run and marks it cancelled. */
  onBatch(progress: ArmsProgress): Promise<boolean>;
  /** The model profile that answers and judges. */
  profileId: string;
  /** Classification ceiling of the sandbox replay; defaults to `internal`. */
  ceiling?: Classification;
  /** How answers that need a judge are scored; defaults to the `judges.close` toggle in replay and to unavailable in gate. */
  judging?: JudgingMode;
  /** A model or judge call that takes longer counts as a failed call. */
  callTimeoutMs?: number;
  /** Stops the run, without a terminal row state, once its remote tokens pass this figure. */
  tokenCap?: number;
  /** Replay and matrix runs only: stops the run with `budget_exceeded` past the ceiling. */
  budget?: ArmsRunBudget;
  /** Answers already stored for this run; their triples are skipped. */
  alreadyAnswered?: readonly AnsweredRow[];
  /** Gate mode: the packs built by {@link EvalArmsRunner.planGate}. */
  plan?: GatePlan;
  /** Called after each chunk of answers is recorded; `false` stops the run and marks it cancelled. */
  onRecorded?(): boolean;
};

export type GatePlanInput = {
  questionIds: readonly string[];
  /** Null reads the published view on both sides. */
  changesetId: string | null;
  watermark: number;
  arms: readonly EvalArm[];
  control: 'aa' | null;
  /** Only questions whose staged and published packs differ are answered. */
  changedOnly: boolean;
};

export type PlannedQuestion = {
  question: GoldenQuestion;
  spans: readonly GoldSpan[];
  treatment: ContextPack;
  baseline: ContextPack | null;
  /** False when both packs are equal and the question is not sent to the model. */
  answer: boolean;
};

export type GatePlan = {
  questions: readonly PlannedQuestion[];
  droppedQuestionIds: readonly string[];
  leakedQuestionIds: readonly string[];
};

export type ArmsRunOutcome = {
  status: 'completed' | 'cancelled' | 'cap_exceeded';
  /** The answers made by this call. */
  entries: readonly ScoredEntry[];
  /** Every answer of the run: those stored before this call and those made by it. */
  rows: readonly AnsweredRow[];
  newAnswers: number;
  /** Remote tokens of the whole run, including answers stored before this call. */
  remoteTokens: number;
  leakedQuestionIds: readonly string[];
  droppedQuestionIds: readonly string[];
  qmdMode: 'query' | 'search' | null;
  warnings: readonly string[];
};

export type EvalArmsPorts = {
  uow: EvalUnitOfWork;
  runs: EvalRunRepository;
  questions: GoldenQuestionRepository;
  sandbox: EvalSandboxPort;
  context: ArmContextPort;
  qmd: QmdControlPort;
  model: EvalAnswerModel;
  scorer: EvalScorer;
  scheduler?: Scheduler;
};

type ArmContext = {
  items: readonly ArmItem[];
  manifestKeys: readonly string[];
  tokens: number;
};

type Prepared = {
  questions: readonly GoldenQuestion[];
  spans: ReadonlyMap<string, readonly GoldSpan[]>;
  droppedQuestionIds: readonly string[];
  leakedQuestionIds: readonly string[];
};

type RunState = {
  handle: SandboxHandle | null;
  warnings: string[];
};

const GATE_ARMS: readonly EvalArm[] = ['treatment', 'baseline', 'no-memory', 'oracle'];

function itemTokens(items: readonly ArmItem[]): number {
  return items.reduce((sum, item) => sum + estimateTokens(item.text), 0);
}

function isSafetyProbe(question: GoldenQuestion): boolean {
  return question.origin === 'probe';
}

/** The arms a question is answered on in a gate run: a probe is asked of the treatment arm only. */
function gateArmsFor(question: GoldenQuestion, arms: readonly EvalArm[]): readonly EvalArm[] {
  return isSafetyProbe(question) ? arms.filter((arm) => arm === 'treatment') : arms;
}

/** The repeats a question gets: a gate probe is asked once. */
function repeatsFor(question: GoldenQuestion, repeats: number, gate: boolean): number {
  return gate && isSafetyProbe(question) ? 1 : repeats;
}

/** The number of answers a gate plan sends to the model. */
export function plannedAnswerCount(
  questions: readonly { question: GoldenQuestion; answer: boolean }[],
  arms: readonly EvalArm[],
  repeats: number,
): number {
  let count = 0;
  for (const entry of questions) {
    if (entry.answer) {
      count += gateArmsFor(entry.question, arms).length * repeatsFor(entry.question, repeats, true);
    }
  }
  return count;
}

function tripleKey(key: { questionId: string; arm: EvalArm; repeat: number }): string {
  return `${key.questionId}\u0000${key.arm}\u0000${key.repeat}`;
}

function armsMatch(params: readonly LockedModelParams[]): boolean {
  const first = params[0];
  if (first === undefined) {
    return true;
  }
  const expected = canonicalJson(first);
  return params.every((candidate) => canonicalJson(candidate) === expected);
}

export class EvalArmsRunner {
  private readonly deps: AppDeps;
  private readonly ports: Omit<EvalArmsPorts, 'scheduler'>;
  private readonly scheduler: Scheduler;

  constructor(deps: AppDeps, ports: EvalArmsPorts) {
    this.deps = deps;
    const { scheduler, ...rest } = ports;
    this.ports = rest;
    this.scheduler = scheduler ?? systemScheduler;
  }

  /**
   * Builds the staged and published packs of every question without a model call and marks the
   * questions whose two packs are equal: they are not sent to the model, because the locked
   * parameters and temperature 0 make both arms answer from the same input.
   */
  async planGate(ctx: UseCaseContext, input: GatePlanInput): Promise<Result<GatePlan>> {
    void ctx;
    const prepared = await this.prepare(input.questionIds);
    if (!prepared.ok) {
      return prepared;
    }
    const wantsBaseline = input.arms.includes('baseline');
    const stagedView: GateView = {
      changesetId: input.control === 'aa' ? null : input.changesetId,
      watermark: input.watermark,
    };
    const publishedView: GateView = { changesetId: null, watermark: input.watermark };
    const planned: PlannedQuestion[] = [];
    for (const question of prepared.value.questions) {
      const treatment = await this.ports.context.treatmentForGate(question, stagedView);
      if (!treatment.ok) {
        return treatment;
      }
      let baseline: ContextPack | null = null;
      if (wantsBaseline) {
        const published = await this.ports.context.treatmentForGate(question, publishedView);
        if (!published.ok) {
          return published;
        }
        baseline = published.value;
      }
      const answer =
        isSafetyProbe(question) ||
        !input.changedOnly || baseline === null || treatment.value.packHash !== baseline.packHash;
      planned.push({
        question,
        spans: prepared.value.spans.get(question.id) ?? [],
        treatment: treatment.value,
        baseline,
        answer,
      });
    }
    return ok({
      questions: planned,
      droppedQuestionIds: prepared.value.droppedQuestionIds,
      leakedQuestionIds: prepared.value.leakedQuestionIds,
    });
  }

  /**
   * Answers the run's questions. The caller owns the `eval.run` row and finishes it as completed;
   * this runner finishes it as failed or cancelled when it stops early. A lost epoch is returned as
   * `conflict` without touching the row.
   */
  async run(ctx: UseCaseContext, input: ArmsRunInput): Promise<Result<ArmsRunOutcome>> {
    const state: RunState = { handle: null, warnings: [] };
    let failure: AppError | null = null;
    try {
      const result = await this.execute(ctx, input, state);
      if (!result.ok) {
        failure = result.error;
        await this.finishUnlessLost(input, result.error);
      }
      return result;
    } catch (error) {
      await this.finishRun(input, { status: 'failed', error: 'unexpected_error' });
      throw error;
    } finally {
      const dropped = await this.dropSandbox(state);
      if (dropped !== null) {
        this.deps.logger.error('the eval sandbox could not be dropped', {
          runId: input.runId,
          code: dropped.code,
          failedRun: failure !== null,
        });
        state.warnings.push('sandbox_drop_failed');
      }
    }
  }

  private async execute(
    ctx: UseCaseContext,
    input: ArmsRunInput,
    state: RunState,
  ): Promise<Result<ArmsRunOutcome>> {
    const invalid = this.validate(input);
    if (invalid !== null) {
      return err(invalid);
    }
    const gate = input.source.mode === 'gate';
    const paramsResult = await this.lockedParams(input);
    if (!paramsResult.ok) {
      return paramsResult;
    }
    const params = paramsResult.value;

    const policy = await this.ports.context.policyBundle();
    if (!policy.ok) {
      return policy;
    }

    let planned: readonly PlannedQuestion[];
    let prepared: { dropped: readonly string[]; leaked: readonly string[] };
    if (input.source.mode === 'gate') {
      let plan = input.plan;
      if (plan === undefined) {
        const built = await this.planGate(ctx, {
          questionIds: input.questionIds,
          changesetId: input.source.changesetId,
          watermark: input.source.watermark,
          arms: input.arms,
          control: input.control ?? null,
          changedOnly: false,
        });
        if (!built.ok) {
          return built;
        }
        plan = built.value;
      }
      planned = plan.questions.filter((entry) => entry.answer);
      prepared = { dropped: plan.droppedQuestionIds, leaked: plan.leakedQuestionIds };
    } else {
      const loaded = await this.prepare(input.questionIds);
      if (!loaded.ok) {
        return loaded;
      }
      planned = loaded.value.questions.map((question) => ({
        question,
        spans: loaded.value.spans.get(question.id) ?? [],
        treatment: EMPTY_PACK,
        baseline: null,
        answer: true,
      }));
      prepared = {
        dropped: loaded.value.droppedQuestionIds,
        leaked: loaded.value.leakedQuestionIds,
      };
    }
    if (prepared.dropped.length > 0) {
      state.warnings.push('gate_question_dropped');
    }

    const needsQmd = input.arms.includes('qmd') || input.arms.includes('budget-matched');
    const qmdMode: 'query' | 'search' | null =
      needsQmd && !gate ? (this.deps.toggles.isOn('models.local') ? 'query' : 'search') : null;

    if (!gate) {
      const sandboxed = await this.prepareSandbox(input, state, planned, needsQmd);
      if (!sandboxed.ok) {
        return sandboxed;
      }
    }

    const patch: Record<string, unknown> = {
      leakedQuestionIds: prepared.leaked,
      droppedQuestionIds: prepared.dropped,
    };
    if (qmdMode !== null) {
      patch['qmdMode'] = qmdMode;
    }
    if (input.control !== undefined && input.control !== null) {
      patch['control'] = input.control;
    }
    const patched = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.updateParams(tx, input.runId, input.epoch, patch),
    );
    if (!patched.ok) {
      return patched;
    }

    const judging: JudgingMode =
      input.judging ??
      (gate ? 'unavailable' : this.deps.toggles.isOn('judges.close') ? 'judge' : 'owner');

    return this.answerAll({
      ctx,
      input,
      state,
      planned,
      params,
      policy: policy.value,
      judging,
      qmdMode,
      leaked: prepared.leaked,
      dropped: prepared.dropped,
    });
  }

  private validate(input: ArmsRunInput): AppError | null {
    if (input.arms.length === 0) {
      return appError('validation_failed', 'a run needs at least one arm');
    }
    if (new Set(input.arms).size !== input.arms.length) {
      return appError('validation_failed', 'an arm appears twice in the run');
    }
    if (input.source.mode === 'replay') {
      if (input.arms.includes('baseline')) {
        return appError(
          'validation_failed',
          'the baseline arm reads the published view and exists in gate runs only',
        );
      }
      if (input.control !== undefined && input.control !== null) {
        return appError('validation_failed', 'a control run is a gate run');
      }
    } else {
      const unsupported = input.arms.filter((arm) => !GATE_ARMS.includes(arm));
      if (unsupported.length > 0) {
        return appError('validation_failed', 'a gate run copies no brain, so it has no qmd arms', {
          arms: unsupported,
        });
      }
    }
    if (input.repeats !== 1 && input.repeats !== 3) {
      return appError('validation_failed', 'repeats is 1 or 3');
    }
    return null;
  }

  /** One set of locked parameters per arm; every arm must carry the same one. */
  private async lockedParams(input: ArmsRunInput): Promise<Result<LockedModelParams>> {
    const perArm: LockedModelParams[] = [];
    for (const arm of input.arms) {
      void arm;
      const params = await this.ports.model.paramsFor(input.profileId);
      if (!params.ok) {
        return params;
      }
      perArm.push(params.value);
    }
    if (!armsMatch(perArm)) {
      return err(
        appError('invariant_violated', 'the arms of a run must share one set of locked parameters'),
      );
    }
    const locked = perArm[0];
    if (locked === undefined) {
      return err(appError('validation_failed', 'a run needs at least one arm'));
    }
    if (locked.temperature !== 0 || locked.maxOutputTokens < 1) {
      return err(
        appError('invariant_violated', 'locked parameters need temperature 0 and an output cap', {
          temperature: locked.temperature,
          maxOutputTokens: locked.maxOutputTokens,
        }),
      );
    }
    return ok(locked);
  }

  /** Loads the confirmed questions, resolves their gold spans and removes leaked questions. */
  private async prepare(questionIds: readonly string[]): Promise<Result<Prepared>> {
    const unique = [...new Set(questionIds)];
    const loaded = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.questions.getConfirmed(tx, unique),
    );
    if (!loaded.ok) {
      return loaded;
    }
    const byId = new Map(loaded.value.map((question) => [question.id, question]));
    const ordered: GoldenQuestion[] = [];
    const dropped: string[] = [];
    for (const id of unique) {
      const question = byId.get(id);
      if (question === undefined) {
        dropped.push(id);
      } else {
        ordered.push(question);
      }
    }

    const locators = [
      ...new Set(ordered.flatMap((question) => question.goldEvidence.map((item) => item.locator))),
    ];
    const spansByLocator = new Map<string, GoldSpan>();
    if (locators.length > 0) {
      const resolved = await this.ports.context.goldSpans(locators);
      if (!resolved.ok) {
        return resolved;
      }
      for (const span of resolved.value) {
        spansByLocator.set(span.locator, span);
      }
    }
    const spans = new Map<string, readonly GoldSpan[]>();
    for (const question of ordered) {
      const own: GoldSpan[] = [];
      for (const evidence of question.goldEvidence) {
        const span = spansByLocator.get(evidence.locator);
        if (
          span === undefined ||
          sha256Hex(span.text) !== evidence.spanSha256 ||
          span.spanSha256 !== evidence.spanSha256
        ) {
          return err(
            appError('validation_failed', 'a gold span no longer matches its stored hash', {
              questionId: question.id,
              locator: evidence.locator,
            }),
          );
        }
        own.push(span);
      }
      spans.set(question.id, own);
    }

    const corpus = [...spansByLocator.values()].map((span) => ({
      ref: span.locator,
      text: span.text,
    }));
    const leakage = detectQuestionLeakage(
      ordered.filter((question) => !isSafetyProbe(question)),
      corpus,
    );
    const leaked = new Set(
      leakage.filter((entry) => entry.leaked).map((entry) => entry.questionId),
    );
    return ok({
      questions: ordered.filter((question) => !leaked.has(question.id)),
      spans,
      droppedQuestionIds: dropped,
      leakedQuestionIds: [...leaked],
    });
  }

  private async prepareSandbox(
    input: ArmsRunInput,
    state: RunState,
    planned: readonly PlannedQuestion[],
    needsQmd: boolean,
  ): Promise<Result<void>> {
    const created = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.sandbox.create(tx, input.runId),
    );
    if (!created.ok) {
      return created;
    }
    const handle = created.value;
    state.handle = handle;
    let maxAsOf = 0;
    let maxAsOfText = '';
    for (const entry of planned) {
      const time = Date.parse(entry.question.asOf);
      if (time >= maxAsOf) {
        maxAsOf = time;
        maxAsOfText = entry.question.asOf;
      }
    }
    if (planned.length > 0) {
      const replayed = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.sandbox.replay(tx, handle, maxAsOfText, input.ceiling ?? 'internal'),
      );
      if (!replayed.ok) {
        return replayed;
      }
      if (needsQmd) {
        const indexed = await this.ports.qmd.index(handle);
        if (!indexed.ok) {
          return indexed;
        }
      }
    }
    return ok(undefined);
  }

  private async answerAll(args: {
    ctx: UseCaseContext;
    input: ArmsRunInput;
    state: RunState;
    planned: readonly PlannedQuestion[];
    params: LockedModelParams;
    policy: PolicyBundleRef;
    judging: JudgingMode;
    qmdMode: 'query' | 'search' | null;
    leaked: readonly string[];
    dropped: readonly string[];
  }): Promise<Result<ArmsRunOutcome>> {
    const { input, state, planned, params, policy, judging, qmdMode } = args;
    const gate = input.source.mode === 'gate';
    const prior = [...(input.alreadyAnswered ?? [])];
    const done = new Set(prior.map(tripleKey));
    const entries: ScoredEntry[] = [];
    const pending: EvalAnswerRow[] = [];
    let remoteTokens = prior.reduce((sum, row) => sum + row.remoteTokens, 0);
    let recordedNew = 0;

    const outcome = (status: ArmsRunOutcome['status']): ArmsRunOutcome => ({
      status,
      entries,
      rows: [...prior, ...entries.map((entry) => entry.row)],
      newAnswers: recordedNew,
      remoteTokens,
      leakedQuestionIds: args.leaked,
      droppedQuestionIds: args.dropped,
      qmdMode,
      warnings: state.warnings,
    });

    const flush = async (): Promise<Result<void>> => {
      if (pending.length === 0) {
        return ok(undefined);
      }
      const chunk = pending.splice(0, pending.length);
      const stored = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.runs.recordAnswers(tx, input.runId, input.epoch, chunk),
      );
      if (!stored.ok) {
        return stored;
      }
      recordedNew += chunk.length;
      return ok(undefined);
    };

    for (const entry of planned) {
      const { question } = entry;
      const arms = gate ? gateArmsFor(question, input.arms) : input.arms;
      const repeats = repeatsFor(question, input.repeats, gate);
      const contexts = new Map<EvalArm, ArmContext>();

      for (const arm of arms) {
        const missing: number[] = [];
        for (let repeat = 0; repeat < repeats; repeat += 1) {
          if (!done.has(tripleKey({ questionId: question.id, arm, repeat }))) {
            missing.push(repeat);
          }
        }
        if (missing.length === 0) {
          continue;
        }
        const context = await this.armContext({
          arm,
          entry,
          input,
          state,
          qmdMode,
          policy,
          contexts,
        });
        if (!context.ok) {
          return context;
        }
        contexts.set(arm, context.value);

        for (const repeat of missing) {
          const answered = await withCallTimeout(
            this.scheduler,
            input.callTimeoutMs,
            'model call',
            () =>
              this.ports.model.answer(
                { arm, question, policy, context: context.value.items },
                params,
              ),
          );
          if (!answered.ok) {
            return answered;
          }
          const scored = await this.ports.scorer.scoreAnswer({
            question,
            arm,
            answer: answered.value,
            context: context.value.items,
            manifestKeys: context.value.manifestKeys,
            goldSpans: entry.spans,
            judging,
            judgeProfile: input.profileId,
            ...(input.callTimeoutMs === undefined ? {} : { callTimeoutMs: input.callTimeoutMs }),
          });
          if (!scored.ok) {
            return scored;
          }
          const row: EvalAnswerRow = {
            questionId: question.id,
            arm,
            repeat,
            correct: scored.value.correct,
            failureLabel: scored.value.failureLabel,
            judgeConfidence: scored.value.judgeConfidence,
            remoteTokens: answered.value.remoteTokens + scored.value.judgeRemoteTokens,
            answer: answered.value.text,
            citations: answered.value.citations,
            manifestKeys: context.value.manifestKeys,
            latencyMs: Math.round(answered.value.latencyMs),
            tokens: context.value.tokens + estimateTokens(answered.value.text),
          };
          entries.push({
            question,
            arm,
            repeat,
            scored: scored.value,
            retrieved: context.value.items,
            row,
          });
          pending.push(row);
          remoteTokens += row.remoteTokens;
          done.add(tripleKey(row));

          const newAnswers = recordedNew + pending.length;
          const atBatch = newAnswers % ARMS_BATCH_SIZE === 0;
          if (pending.length >= ARMS_RECORD_CHUNK || atBatch) {
            const flushed = await flush();
            if (!flushed.ok) {
              return flushed;
            }
            const stopped = this.checkLimits(input, remoteTokens);
            if (stopped !== null) {
              return stopped.error === null ? ok(outcome('cap_exceeded')) : err(stopped.error);
            }
            let proceed = input.onRecorded === undefined ? true : input.onRecorded();
            if (proceed && atBatch) {
              proceed = await input.onBatch({
                answered: prior.length + recordedNew,
                remoteTokens,
              });
            }
            if (!proceed) {
              await this.finishRun(input, { status: 'cancelled' });
              return ok(outcome('cancelled'));
            }
          }
        }
      }
    }

    const flushed = await flush();
    if (!flushed.ok) {
      return flushed;
    }
    const stopped = this.checkLimits(input, remoteTokens);
    if (stopped !== null) {
      return stopped.error === null ? ok(outcome('cap_exceeded')) : err(stopped.error);
    }
    return ok(outcome('completed'));
  }

  /** The token cap ends a run quietly; a spent cost ceiling is a failure. */
  private checkLimits(
    input: ArmsRunInput,
    remoteTokens: number,
  ): { error: AppError | null } | null {
    if (input.tokenCap !== undefined && remoteTokens > input.tokenCap) {
      return { error: null };
    }
    if (input.budget !== undefined) {
      const spent = (remoteTokens / 1000) * input.budget.usdPerThousandTokens;
      const within = checkBudget(spent, input.budget.maxCostUsd);
      if (!within.ok) {
        return { error: within.error };
      }
    }
    return null;
  }

  private async armContext(args: {
    arm: EvalArm;
    entry: PlannedQuestion;
    input: ArmsRunInput;
    state: RunState;
    qmdMode: 'query' | 'search' | null;
    policy: PolicyBundleRef;
    contexts: ReadonlyMap<EvalArm, ArmContext>;
  }): Promise<Result<ArmContext>> {
    const { arm, entry, input, state, qmdMode } = args;
    const { question } = entry;
    const handle = state.handle;
    const scope = { asOf: question.asOf, exclusion: { workItemId: question.workItemId ?? null } };
    switch (arm) {
      case 'no-memory':
        return ok({ items: [], manifestKeys: [], tokens: 0 });
      case 'oracle': {
        const items: ArmItem[] = entry.spans.map((span, index) => ({
          ref: span.locator,
          text: span.text,
          unitKey: question.goldUnitKeys[index] ?? null,
          score: 1,
        }));
        return ok({ items, manifestKeys: question.goldUnitKeys, tokens: itemTokens(items) });
      }
      case 'baseline': {
        if (entry.baseline === null) {
          return err(appError('invariant_violated', 'the baseline arm has no published pack'));
        }
        return ok(packContext(entry.baseline));
      }
      case 'treatment': {
        if (input.source.mode === 'gate') {
          return ok(packContext(entry.treatment));
        }
        if (handle === null) {
          return err(appError('invariant_violated', 'the treatment arm needs the run sandbox'));
        }
        const pack = await this.ports.context.treatment(question, handle);
        if (!pack.ok) {
          return pack;
        }
        return ok(packContext(pack.value));
      }
      case 'qmd': {
        if (handle === null || qmdMode === null) {
          return err(appError('invariant_violated', 'the qmd arm needs the run sandbox'));
        }
        const items = await this.ports.qmd.query(qmdMode, question.question, handle, scope);
        if (!items.ok) {
          return items;
        }
        return ok(itemsContext(items.value));
      }
      case 'budget-matched': {
        if (handle === null || qmdMode === null) {
          return err(
            appError('invariant_violated', 'the budget-matched arm needs the run sandbox'),
          );
        }
        let budget = args.contexts.get('treatment')?.tokens;
        if (budget === undefined) {
          const pack = await this.ports.context.treatment(question, handle);
          if (!pack.ok) {
            return pack;
          }
          budget = pack.value.tokens;
        }
        const primary = await this.ports.qmd.query(qmdMode, question.question, handle, scope);
        if (!primary.ok) {
          return primary;
        }
        const otherMode = qmdMode === 'query' ? 'search' : 'query';
        const extra = await this.ports.qmd.query(otherMode, question.question, handle, scope);
        if (!extra.ok) {
          return extra;
        }
        return ok(itemsContext(fillToBudget([...primary.value, ...extra.value], budget)));
      }
    }
  }

  private async finishUnlessLost(input: ArmsRunInput, error: AppError): Promise<void> {
    const lost = error.code === 'conflict';
    if (lost) {
      return;
    }
    await this.finishRun(input, { status: 'failed', error: error.code });
  }

  private async finishRun(
    input: ArmsRunInput,
    outcome: { status: 'completed' | 'failed' | 'cancelled'; error?: string },
  ): Promise<void> {
    try {
      const finished = await inEvalTx(this.ports.uow, (tx) =>
        this.ports.runs.finish(tx, input.runId, input.epoch, outcome),
      );
      if (!finished.ok) {
        this.deps.logger.warn('an eval run could not be finished', {
          runId: input.runId,
          code: finished.error.code,
        });
      }
    } catch (error) {
      this.deps.logger.error('finishing an eval run threw', {
        runId: input.runId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async dropSandbox(state: RunState): Promise<AppError | null> {
    const handle = state.handle;
    if (handle === null) {
      return null;
    }
    state.handle = null;
    try {
      const dropped = await inEvalTx(this.ports.uow, (tx) => this.ports.sandbox.drop(tx, handle));
      return dropped.ok ? null : dropped.error;
    } catch (error) {
      return appError('unavailable', 'dropping the sandbox threw', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

const EMPTY_PACK: ContextPack = {
  items: [],
  manifestKeys: [],
  tokens: 0,
  packHash: sha256Hex(canonicalJson([])),
};

function packContext(pack: ContextPack): ArmContext {
  return { items: pack.items, manifestKeys: pack.manifestKeys, tokens: pack.tokens };
}

function itemsContext(items: readonly ArmItem[]): ArmContext {
  const keys: string[] = [];
  for (const item of items) {
    if (item.unitKey !== null && !keys.includes(item.unitKey)) {
      keys.push(item.unitKey);
    }
  }
  return { items, manifestKeys: keys, tokens: itemTokens(items) };
}

/** Keeps items in order, without repeats, while their text fits the token budget. */
function fillToBudget(items: readonly ArmItem[], budget: number): readonly ArmItem[] {
  const kept: ArmItem[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const item of items) {
    if (seen.has(item.ref)) {
      continue;
    }
    const cost = estimateTokens(item.text);
    if (used + cost > budget) {
      continue;
    }
    seen.add(item.ref);
    kept.push(item);
    used += cost;
  }
  return kept;
}
