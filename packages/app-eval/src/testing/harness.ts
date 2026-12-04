// SPDX-License-Identifier: Apache-2.0
// A fully wired evaluation stack over the in-memory fakes, for tests of the runners and services.

import type { AppDeps } from '@ambrosio/app-kit';
import { toIso } from '@ambrosio/kernel';

import { EvalArmsRunner } from '../eval-arms-runner';
import { EvalScorer } from '../eval-scorer';
import { GateProbeRunner } from '../gate-probe-runner';
import { GoldenSetService } from '../golden-set-service';
import type { JudgeMeasurement } from '../ports/eval';
import { T3ProbeAdapter } from '../t3-probe-adapter';
import type { CountingIds, TestClock } from './deps';
import { createEvalTestDeps, type EvalTestDeps } from './deps';
import {
  FakeAnswerModel,
  FakeArmContext,
  FakeBrain,
  FakeCanaryCorpus,
  FakeEvalSandbox,
  FakeGateViewReader,
  FakeJudge,
  FakeQmd,
  ManualScheduler,
} from './fake-ports';
import { FakeEvalUnitOfWork } from './fake-uow';
import {
  InMemoryAcceptanceRepository,
  InMemoryEvalRunRepository,
  InMemoryGoldenQuestionRepository,
  InMemoryJudgeCalibrationRepository,
} from './in-memory-repositories';

export type EvalHarness = {
  readonly deps: AppDeps;
  readonly clock: TestClock;
  readonly ids: CountingIds;
  readonly uow: FakeEvalUnitOfWork;
  readonly scheduler: ManualScheduler;
  readonly brain: FakeBrain;
  readonly questions: InMemoryGoldenQuestionRepository;
  readonly acceptance: InMemoryAcceptanceRepository;
  readonly runs: InMemoryEvalRunRepository;
  readonly calibration: InMemoryJudgeCalibrationRepository;
  readonly sandbox: FakeEvalSandbox;
  readonly context: FakeArmContext;
  readonly qmd: FakeQmd;
  readonly model: FakeAnswerModel;
  readonly judge: FakeJudge;
  readonly canaries: FakeCanaryCorpus;
  readonly gateView: FakeGateViewReader;
  readonly scorer: EvalScorer;
  readonly arms: EvalArmsRunner;
  readonly gate: GateProbeRunner;
  readonly t3: T3ProbeAdapter;
  readonly goldenSet: GoldenSetService;
};

/** A measurement that qualifies a profile as the gate's calibrated judge at the harness clock. */
export function calibratedMeasurement(
  profile: string,
  now: Date,
  overrides: Partial<JudgeMeasurement> = {},
): JudgeMeasurement {
  return {
    profile,
    flavourFamily: 'general',
    measuredAt: toIso(now),
    promptHash: 'prompt-hash',
    modelVersion: 'model-version',
    modelFamily: 'family-a',
    correct: 98,
    total: 100,
    plattA: null,
    plattB: null,
    ece: null,
    ...overrides,
  };
}

export function createEvalHarness(
  options: {
    toggles?: Parameters<typeof createEvalTestDeps>[0];
    settings?: Parameters<typeof createEvalTestDeps>[1];
  } = {},
): EvalHarness {
  const base: EvalTestDeps = createEvalTestDeps(options.toggles, options.settings);
  const { deps, clock, ids } = base;
  const uow = new FakeEvalUnitOfWork();
  const scheduler = new ManualScheduler(clock);
  const brain = new FakeBrain();
  const questions = new InMemoryGoldenQuestionRepository(clock);
  const acceptance = new InMemoryAcceptanceRepository();
  const runs = new InMemoryEvalRunRepository(clock, ids);
  const calibration = new InMemoryJudgeCalibrationRepository();
  const sandbox = new FakeEvalSandbox(brain);
  const context = new FakeArmContext(brain);
  const qmd = new FakeQmd(brain);
  const model = new FakeAnswerModel(uow);
  const judge = new FakeJudge(uow);
  const canaries = new FakeCanaryCorpus();
  const gateView = new FakeGateViewReader();
  const scorer = new EvalScorer({ judge, calibration, uow, scheduler });
  const arms = new EvalArmsRunner(deps, {
    uow,
    runs,
    questions,
    sandbox,
    context,
    qmd,
    model,
    scorer,
    scheduler,
  });
  const gate = new GateProbeRunner(deps, {
    runs,
    uow,
    arms,
    gate: gateView,
    questions,
    acceptance,
    calibration,
    model,
    settings: deps.settings,
    scheduler,
  });
  const t3 = new T3ProbeAdapter(deps, { runs, uow, model, scorer, context });
  const goldenSet = new GoldenSetService(deps, { uow, questions, acceptance });
  return {
    deps,
    clock,
    ids,
    uow,
    scheduler,
    brain,
    questions,
    acceptance,
    runs,
    calibration,
    sandbox,
    context,
    qmd,
    model,
    judge,
    canaries,
    gateView,
    scorer,
    arms,
    gate,
    t3,
    goldenSet,
  };
}
