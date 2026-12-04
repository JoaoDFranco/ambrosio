// SPDX-License-Identifier: Apache-2.0
// The evaluation services of a workspace: golden set, scorer, arms runner, gate probe runner,
// canary scanner and the retrieval the arms read through. Everything runs on the eval pool, whose
// unit of work is the only handle on it. Ports without an implementation answer `unavailable`.

import path from 'node:path';

import { QmdControlAdapter } from '@ambrosio/adapters/eval';
import {
  PgAcceptanceFileSource,
  PgAcceptanceRepository,
  PgCanaryCorpus,
  PgEvalRunRepository,
  PgEvalSandboxSchemaManager,
  PgGateCandidatesRepository,
  PgGateViewReader,
  PgGoldenQuestionRepository,
  PgSandboxCandidatesRepository,
  type SandboxQuestion,
} from '@ambrosio/adapters/postgres';
import {
  CanaryScanner,
  EvalArmsRunner,
  EvalScorer,
  GateProbeRunner,
  GoldenSetService,
  T3ProbeAdapter,
  type CanaryCorpusPort,
  type GateViewReader,
  type JudgeCalibrationRepository,
  type QmdControlPort,
  type SandboxHandle,
} from '@ambrosio/app-eval';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  RetrievalService,
  type AcceptanceFileSource,
  type ProbeRunner,
  type Reranker,
  type RetrievalResult,
  type T3ProbeRunner,
} from '@ambrosio/app-knowledge';
import type { PolicyService } from '@ambrosio/app-packs';
import { appError, err, estimateTokens, type Clock, type Result } from '@ambrosio/kernel';
import type { Classification, WorkspaceSlug } from '@ambrosio/schemas';

import {
  createEvalBridges,
  type EvalBridges,
  type EvalRetrievalFactory,
  type GitFileReader,
} from '../wiring/eval-bridges.js';
import { T3ProbeBridge } from '../wiring/knowledge-bridges.js';

import type { BindingLedger } from './ledger.js';
import { classifiedRouterScope, type ModelStack } from './model-stack.js';
import type { WorkspacePools } from './pools.js';
import {
  DenyCrossWorkspaceLinks,
  EvalPoolAsUnitOfWork,
  GoldenDraftedProbeLookup,
  NoRetrievalCache,
  nodeSandboxFileSystem,
} from './support.js';
import { unavailablePort } from './unavailable.js';

/** Content the evaluation reads and the models see never goes beyond this classification. */
export const EVAL_CLASSIFICATION_CEILING: Classification = 'internal';

export type EvalRetrievalSource =
  | { readonly kind: 'gate'; readonly changesetId: string | null; readonly watermark: number }
  | {
      readonly kind: 'sandbox';
      readonly handle: SandboxHandle;
      readonly question: SandboxQuestion;
    };

export type EvaluationServices = {
  readonly golden: GoldenSetService;
  readonly scorer: EvalScorer;
  readonly arms: EvalArmsRunner;
  readonly probes: GateProbeRunner;
  readonly canary: CanaryScanner;
  readonly t3: T3ProbeAdapter;
  readonly bridges: EvalBridges;
  readonly acceptanceFile: AcceptanceFileSource;
  readonly gateViews: GateViewReader;
  readonly canaryCorpus: CanaryCorpusPort;
  readonly qmd: QmdControlPort;
  readonly probeRunner: ProbeRunner;
  readonly t3Runner: T3ProbeRunner;
  /** A retrieval service over one gate view or sandbox, running on the eval pool with no cache. */
  readonly evalRetrieval: (source: EvalRetrievalSource) => RetrievalService;
  readonly gaps: Readonly<Record<string, string>>;
};

export type EvalInput = {
  readonly slug: WorkspaceSlug;
  readonly root: string;
  readonly deps: AppDeps;
  readonly ctx: UseCaseContext;
  readonly clock: Clock;
  readonly pools: WorkspacePools;
  readonly models: ModelStack;
  readonly ledger: BindingLedger;
};

export function buildEvalServices(input: EvalInput): EvaluationServices {
  const { deps, ctx, clock, pools, models, ledger } = input;
  const evalUow = pools.evalUow;
  const scratchRoot = path.join(input.root, 'eval', 'scratch');
  const questions = new PgGoldenQuestionRepository(clock);
  const acceptance = new PgAcceptanceRepository();
  const runs = new PgEvalRunRepository();

  const retrievalDeps: AppDeps = { ...deps, uow: new EvalPoolAsUnitOfWork(evalUow) };
  const reranker = unavailablePort<Reranker>('Retrieval reranking');
  const evalRetrieval = (source: EvalRetrievalSource): RetrievalService =>
    new RetrievalService(retrievalDeps, {
      index:
        source.kind === 'gate'
          ? new PgGateCandidatesRepository(source.changesetId, source.watermark)
          : new PgSandboxCandidatesRepository(source.handle, source.question),
      cache: new NoRetrievalCache(),
      reranker,
      links: new DenyCrossWorkspaceLinks(),
    });
  ledger.bind('ArmContextPort.treatmentForGate', evalRetrieval, evalUow);
  ledger.bind('ArmContextPort.treatment', evalRetrieval, evalUow);

  const retrieval: EvalRetrievalFactory = {
    forGate: (view) =>
      evalRetrieval({ kind: 'gate', changesetId: view.changesetId, watermark: view.watermark }),
    forSandbox: (handle) => ({
      retrieve: (callCtx, query): Promise<Result<RetrievalResult>> => {
        if (query.asOf === undefined) {
          return Promise.resolve(
            err(appError('validation_failed', 'A sandbox retrieval needs the question instant')),
          );
        }
        return evalRetrieval({
          kind: 'sandbox',
          handle,
          question: { asOf: query.asOf, workItemId: null },
        }).retrieve(callCtx, query);
      },
    }),
  };

  const golden = new GoldenSetService(deps, { uow: evalUow, questions, acceptance });
  const routerScope = classifiedRouterScope(ctx, clock, EVAL_CLASSIFICATION_CEILING);
  const bridges = createEvalBridges({
    ctx,
    retrieval,
    git: unavailablePort<GitFileReader>('Gold span source'),
    policy: unavailablePort<Pick<PolicyService, 'bundleFor'>>('Policy bundles'),
    policyInput: { bundleKeys: [], touchedPaths: [], labels: [] },
    scopes: [],
    classificationCeiling: EVAL_CLASSIFICATION_CEILING,
    countTokens: estimateTokens,
    router: models.router,
    profiles: models.catalog,
    routerScope,
    golden,
    drafted: new GoldenDraftedProbeLookup(evalUow, questions),
    clock,
    probeStratum: 'current',
  });
  ledger.bind('ModelProfileAvailability', bridges.profileAvailability, null);
  ledger.bind('EvalTuningSink', bridges.tuning, evalUow);
  ledger.bind('JudgePort', bridges.judge, null);
  ledger.bind('EvalAnswerModel', bridges.answerModel, null);

  const calibration = unavailablePort<JudgeCalibrationRepository>('Judge calibration');
  const scorer = new EvalScorer({ judge: bridges.judge, calibration, uow: evalUow });
  const qmd = ledger.bind('QmdControlPort', new QmdControlAdapter({ scratchRoot }), null);
  const arms = new EvalArmsRunner(deps, {
    uow: evalUow,
    runs,
    questions,
    sandbox: new PgEvalSandboxSchemaManager(
      pools.databases.eval,
      nodeSandboxFileSystem,
      scratchRoot,
    ),
    context: bridges.armContext,
    qmd,
    model: bridges.answerModel,
    scorer,
  });
  const gateViews = ledger.bind('GateViewReader', new PgGateViewReader(), evalUow);
  const probes = new GateProbeRunner(deps, {
    runs,
    uow: evalUow,
    arms,
    gate: gateViews,
    questions,
    acceptance,
    calibration,
    model: bridges.answerModel,
    settings: deps.settings,
    ceiling: EVAL_CLASSIFICATION_CEILING,
  });
  const probeRunner = ledger.bind('ProbeRunner', probes, evalUow);
  const t3 = new T3ProbeAdapter(deps, {
    runs,
    uow: evalUow,
    model: bridges.answerModel,
    scorer,
    context: bridges.armContext,
  });
  const t3Runner = ledger.bind('T3ProbeRunner', new T3ProbeBridge(t3, ctx), null);
  const canaryCorpus = ledger.bind('CanaryCorpusPort', new PgCanaryCorpus(evalUow), evalUow);
  ledger.bind('EvalUnitOfWork', evalUow, evalUow);
  const acceptanceFile = ledger.bind(
    'AcceptanceFileSource',
    new PgAcceptanceFileSource(evalUow, acceptance),
    evalUow,
  );

  return {
    golden,
    scorer,
    arms,
    probes,
    canary: new CanaryScanner(deps, { uow: evalUow, questions, corpus: canaryCorpus }),
    t3,
    bridges,
    acceptanceFile,
    gateViews,
    canaryCorpus,
    qmd,
    probeRunner,
    t3Runner,
    evalRetrieval,
    gaps: {
      judgeCalibration: 'The judge prompt hash and model version have no source to calibrate against',
      policyBundles: 'No source supplies the policy rules a bundle compiles from',
      goldSpans: 'Nothing maps a repository name to a local checkout for gold span reads',
      reranking: 'No reranker adapter exists',
    },
  };
}
