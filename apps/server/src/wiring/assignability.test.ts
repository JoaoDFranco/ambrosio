// SPDX-License-Identifier: Apache-2.0
import type {
  GateProbeRunner,
  JudgePort,
  EvalAnswerModel,
  T3ProbeAdapter,
} from '@ambrosio/app-eval';
import type { BagService, BlueprintCompileService } from '@ambrosio/app-blueprints';
import type {
  ChangesetService,
  ContestService,
  ContextCompilerService,
  KnowledgeService,
  LibraryService,
  ModelProfileAvailability,
  ProbeRunner,
  PromotionGatePort,
  RetrievalService,
  T3ProbeRunner,
  ValidatedProposalPipeline,
} from '@ambrosio/app-knowledge';
import type { PolicyService } from '@ambrosio/app-packs';
import type { ModelRouterService, OutboxService } from '@ambrosio/app-platform';
import type { GoldenSetService } from '@ambrosio/app-eval';
import type {
  ActiveRunCounter,
  RollingSummaryDrafter,
  StudyBookPort,
  StudyProposalSink,
  StudyTeacherPort,
} from '@ambrosio/app-projects';
import type { ProposalSink, StudyItems } from '@ambrosio/app-learning';
import type { BagSignals } from '@ambrosio/app-reviews';
import type { IntakeDossierLookup } from '@ambrosio/app-tickets';
import type {
  BlueprintLookupForRuns,
  ContextCompilerPort,
  IntakeService,
  KnowledgeLookup,
  PolicyLookup,
  RunService,
  WatermarkSource,
} from '@ambrosio/app-work';
import { describe, expectTypeOf, it } from 'vitest';

import type { CompiledBlueprintBridge } from './blueprints-bridges.js';
import type { RetrievalReader } from './bridge-call.js';
import type {
  GoldenDrafter,
  RouterEvalAnswerModel,
  RouterJudge,
  RouterModelProfileAvailability,
} from './eval-bridges.js';
import type { FederationPromotionGate } from './federation-bridges.js';
import type { T3ProbeBridge } from './knowledge-bridges.js';
import type { OutboxDrafter, StudyItemBridge, ValidatedProposalSink } from './learning-bridges.js';
import type {
  FeatureRunCounter,
  KnowledgeStudyProposals,
  LibraryStudyBook,
  RouterRollingSummaryDrafter,
  RouterStudyTeacher,
} from './projects-bridges.js';
import type { BagSignalBridge } from './reviews-bridges.js';
import type { IntakeDossierBridge } from './tickets-bridges.js';
import type {
  ChangesetWatermarkSource,
  KnowledgeLookupBridge,
  ProjectPolicyLookup,
  RunContextBridge,
} from './work-bridges.js';

describe('port assignability', () => {
  it('lets the gate probe runner stand in for the changeset service probe runner', () => {
    expectTypeOf<GateProbeRunner>().toExtend<ProbeRunner>();
  });

  it('lets the zero-shot probe bridge stand in for the retirement probe runner', () => {
    expectTypeOf<T3ProbeBridge>().toExtend<T3ProbeRunner>();
  });

  it('lets the zero-shot probe adapter satisfy the bridge dependency', () => {
    expectTypeOf<T3ProbeAdapter>().toExtend<Pick<T3ProbeAdapter, 'runZeroShot'>>();
  });

  it('lets the router bridges stand in for the evaluation and gate ports', () => {
    expectTypeOf<RouterEvalAnswerModel>().toExtend<EvalAnswerModel>();
    expectTypeOf<RouterJudge>().toExtend<JudgePort>();
    expectTypeOf<RouterModelProfileAvailability>().toExtend<ModelProfileAvailability>();
  });

  it('lets the provider services satisfy the narrow dependencies of the bridges', () => {
    expectTypeOf<RetrievalService>().toExtend<RetrievalReader>();
    expectTypeOf<GoldenSetService>().toExtend<GoldenDrafter>();
    expectTypeOf<OutboxService>().toExtend<OutboxDrafter>();
    expectTypeOf<ContestService>().toExtend<Pick<ContestService, 'recordRecheck'>>();
    expectTypeOf<ModelRouterService>().toExtend<Pick<ModelRouterService, 'run'>>();
  });

  it('lets the provider services satisfy the narrow dependencies of the context bridges', () => {
    expectTypeOf<ChangesetService>().toExtend<Pick<ChangesetService, 'currentWatermark'>>();
    expectTypeOf<RetrievalService>().toExtend<Pick<RetrievalService, 'retrieve'>>();
    expectTypeOf<KnowledgeService>().toExtend<
      Pick<KnowledgeService, 'propose' | 'decideProposal'>
    >();
    expectTypeOf<ValidatedProposalPipeline>().toExtend<Pick<ValidatedProposalPipeline, 'submit'>>();
    expectTypeOf<ContextCompilerService>().toExtend<Pick<ContextCompilerService, 'compile'>>();
    expectTypeOf<PolicyService>().toExtend<Pick<PolicyService, 'bundleFor'>>();
    expectTypeOf<LibraryService>().toExtend<Pick<LibraryService, 'get' | 'save'>>();
    expectTypeOf<RunService>().toExtend<Pick<RunService, 'list'>>();
    expectTypeOf<IntakeService>().toExtend<Pick<IntakeService, 'get'>>();
    expectTypeOf<BagService>().toExtend<Pick<BagService, 'recordSignal'>>();
    expectTypeOf<BlueprintCompileService>().toExtend<Pick<BlueprintCompileService, 'compile'>>();
  });

  it('lets the context bridges stand in for the consumer ports', () => {
    expectTypeOf<ChangesetWatermarkSource>().toExtend<WatermarkSource>();
    expectTypeOf<KnowledgeLookupBridge>().toExtend<KnowledgeLookup>();
    expectTypeOf<RunContextBridge>().toExtend<ContextCompilerPort>();
    expectTypeOf<ProjectPolicyLookup>().toExtend<PolicyLookup>();
    expectTypeOf<CompiledBlueprintBridge>().toExtend<BlueprintLookupForRuns>();
    expectTypeOf<BagSignalBridge>().toExtend<BagSignals>();
    expectTypeOf<IntakeDossierBridge>().toExtend<IntakeDossierLookup>();
    expectTypeOf<StudyItemBridge>().toExtend<StudyItems>();
    expectTypeOf<ValidatedProposalSink>().toExtend<ProposalSink>();
    expectTypeOf<FeatureRunCounter>().toExtend<ActiveRunCounter>();
    expectTypeOf<LibraryStudyBook>().toExtend<StudyBookPort>();
    expectTypeOf<KnowledgeStudyProposals>().toExtend<StudyProposalSink>();
    expectTypeOf<RouterRollingSummaryDrafter>().toExtend<RollingSummaryDrafter>();
    expectTypeOf<RouterStudyTeacher>().toExtend<StudyTeacherPort>();
    expectTypeOf<FederationPromotionGate>().toExtend<PromotionGatePort>();
  });
});
