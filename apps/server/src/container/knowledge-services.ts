// SPDX-License-Identifier: Apache-2.0
// The knowledge services of a workspace: the validated proposal pipeline, changesets, exact
// accept, contests, ingest, source events, the privacy purge, decision intelligence, the Dream
// recheck core, the git mirror and probe retrieval. Services that write the brain run on the
// review pool; each port that crosses a pool boundary is recorded in the binding ledger with the
// unit of work its consumer runs it on.

import path from 'node:path';

import { WorkspaceBackupAdapter } from '@ambrosio/adapters/docker';
import {
  FsConvertedMarkdownStore,
  FsSourceFileEraser,
  LocalDocumentConverter,
} from '@ambrosio/adapters/fs';
import { BrainMirrorRepo, mirrorRootFor } from '@ambrosio/adapters/git';
import {
  PgBrainGraphLintRepository,
  PgChangesetsRepository,
  PgContestRecheckReader,
  PgContestsRepository,
  PgDecisionGraphRepository,
  PgDreamCheckpointsRepository,
  PgDreamDirtySet,
  PgEvidenceRepository,
  PgExtractionCacheRepository,
  PgFilteredCandidatesRepository,
  PgIngestDedupeLookup,
  PgIngestProposalReader,
  PgIngestSourceRepository,
  PgLibraryBooksRepository,
  PgPrivacyPurgePort,
  PgProposalRejector,
  PgProposalRepository,
  PgReviewWritePort,
  PgSourceEventRepository,
  PgSourceRepository,
  PgUnitRepository,
  PgUnitStatePort,
  PgValidatorContextReader,
} from '@ambrosio/adapters/postgres';
import type { PackSource } from '@ambrosio/app-packs';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  ChangesetService,
  ContestService,
  DecisionIntelligenceService,
  DreamCoreV2,
  DreamOrchestratorV2,
  ExactAcceptService,
  IngestService,
  LibraryService,
  MirrorPublisher,
  PatternClassificationScanner,
  PrivacyPurgeService,
  RetrievalService,
  SourceEventService,
  ValidatedProposalPipeline,
  type BadgeInputReader,
  type CloudReplicaGate,
  type DecisionReadPolicy,
  type DreamModelCache,
  type DreamModels,
  type DreamSourceCursor,
  type DreamSpendMeter,
  type DreamUnitReader,
  type HostConditions,
  type MorningTriageSink,
  type DreamDirtyStore,
  type PoolUnitsOfWork,
  type Reranker,
  type TopicViewSource,
} from '@ambrosio/app-knowledge';
import { structureCounts } from '@ambrosio/domain-knowledge';
import { RRF_K } from '@ambrosio/domain-knowledge';
import { ok, type Clock, type Result } from '@ambrosio/kernel';
import {
  UnitFlavourV2Schema,
  validate,
  type Classification,
  type UnitFlavourV2,
  type WorkspaceSlug,
} from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';
import {
  ContestRecheckBridge,
  EventDigestSink,
  RetrievalProbeAnswerer,
  RouterIngestModelJobs,
  RouterRepairPort,
} from '../wiring/knowledge-bridges.js';

import type { EvaluationServices } from './eval-services.js';
import type { BindingLedger } from './ledger.js';
import { classifiedRouterScope, type ModelStack } from './model-stack.js';
import type { WorkspacePools } from './pools.js';
import type { AdapterSlots } from './slots.js';
import {
  DenyCrossWorkspaceLinks,
  NoRetrievalCache,
  NO_OWNER_CREDENTIALS,
  ReadPoolDedupeLookup,
  UnavailableBookRenderer,
  WorkspaceBackupLister,
} from './support.js';
import { unavailablePort } from './unavailable.js';

import type { ApprovalService } from '@ambrosio/app-platform';
import type { SecretStore } from '@ambrosio/adapters/secrets';

/** Bounds the document converter's runtime and its output size. */
const CONVERTER_TIMEOUT_MS = 60_000;
const CONVERTER_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Content the knowledge jobs send to a model never goes beyond this classification. */
const KNOWLEDGE_CLASSIFICATION_CEILING: Classification = 'confidential';

/**
 * A retrieved unit counts as an answer to an ingest probe when its fused score reaches what a
 * third-ranked hit in a single channel earns.
 */
export const PROBE_MIN_FUSED_SCORE = 1 / (RRF_K + 3);

/** Name of the Dream model profile; no model is reachable under it until providers exist. */
const DREAM_MODEL_PROFILE = 'extraction';

export type KnowledgeServices = {
  readonly flavours: ReadonlyMap<string, UnitFlavourV2>;
  readonly pipeline: ValidatedProposalPipeline;
  readonly changesets: ChangesetService;
  readonly accept: ExactAcceptService;
  readonly contests: ContestService;
  readonly ingest: IngestService;
  readonly sourceEvents: SourceEventService;
  readonly purge: PrivacyPurgeService;
  readonly decisions: DecisionIntelligenceService;
  readonly dream: DreamCoreV2;
  readonly dreamRuns: DreamOrchestratorV2;
  readonly library: LibraryService;
  readonly mirror: MirrorPublisher;
  readonly retrieval: RetrievalService;
  readonly digest: EventDigestSink;
  readonly gaps: Readonly<Record<string, string>>;
};

export type KnowledgeInput = {
  readonly slug: WorkspaceSlug;
  readonly root: string;
  readonly config: LoadedConfig;
  readonly slots: AdapterSlots;
  readonly secrets: SecretStore;
  readonly deps: AppDeps;
  readonly reviewDeps: AppDeps;
  readonly ctx: UseCaseContext;
  readonly clock: Clock;
  readonly pools: WorkspacePools;
  readonly reviewApprovals: ApprovalService;
  readonly packSource: PackSource;
  readonly models: ModelStack;
  readonly evaluation: EvaluationServices;
  readonly ledger: BindingLedger;
  readonly systemActor: string;
};

/**
 * Reads every unit flavour the loaded packs define, keyed by its namespaced key. A flavour file
 * that does not match the flavour schema is left out, so proposals of that flavour fail
 * validation instead of running against an unchecked definition.
 */
export async function loadFlavours(
  source: PackSource,
  ctx: UseCaseContext,
): Promise<Result<ReadonlyMap<string, UnitFlavourV2>>> {
  const loads = await source.loadWorkspacePacks(ctx);
  if (!loads.ok) {
    return loads;
  }
  const flavours = new Map<string, UnitFlavourV2>();
  for (const load of loads.value) {
    for (const file of load.files) {
      if (!file.path.startsWith('unit-flavours/') || file.path.endsWith('org-brain-roles.yaml')) {
        continue;
      }
      const parsed = validate(UnitFlavourV2Schema, file.data);
      if (parsed.ok) {
        flavours.set(parsed.value.key, parsed.value);
      }
    }
  }
  return ok(flavours);
}

export function buildKnowledgeServices(
  input: KnowledgeInput,
  flavours: ReadonlyMap<string, UnitFlavourV2>,
): KnowledgeServices {
  const { slug, deps, reviewDeps, ctx, clock, pools, models, evaluation, ledger } = input;
  const reviewApprovals = input.reviewApprovals;
  const units = new PgUnitRepository();
  const proposals = new PgProposalRepository();
  const converted = ledger.bind('ConvertedMarkdownStore', new FsConvertedMarkdownStore(input.root), null);
  const repairScope = classifiedRouterScope(ctx, clock, KNOWLEDGE_CLASSIFICATION_CEILING);
  const ingestScope = classifiedRouterScope(ctx, clock, KNOWLEDGE_CLASSIFICATION_CEILING);

  const digest = new EventDigestSink({
    uow: pools.uows.app,
    events: deps.events,
    clock,
    logger: deps.logger,
    actor: input.systemActor,
  });
  ledger.bind('SkippedStepCollector', digest, pools.uows.app);
  const alerts = ledger.bind('DigestAlertSink', digest, pools.uows.app);

  const pipelinePools: PoolUnitsOfWork = {
    review: pools.uows.review,
    read: pools.uows.read,
    app: pools.uows.app,
  };
  ledger.bind('PoolUnitsOfWork', pipelinePools, 'all');
  const validatorSettings = {
    workspaceId: ctx.workspaceId,
    flavours,
    allowedScopePrefixes: [slug],
    snapshots: converted,
  };
  const pipeline = new ValidatedProposalPipeline(reviewDeps, {
    proposals,
    validatorContext: ledger.bind(
      'ValidatorContextPort',
      new PgValidatorContextReader(validatorSettings),
      pools.uows.read,
    ),
    repair: ledger.bind('RepairPort', new RouterRepairPort(models.router, repairScope), null),
    digest,
    pools: pipelinePools,
  });

  const reviewWrite = new PgReviewWritePort();
  const mirror = new MirrorPublisher(
    { ...deps, uow: pools.uows.read },
    { units, proposals, mirror: new BrainMirrorRepo(mirrorRootFor(input.config.home, slug)) },
  );
  const changesets = new ChangesetService(reviewDeps, {
    changesets: new PgChangesetsRepository(),
    review: reviewWrite,
    units,
    proposals,
    probes: evaluation.probeRunner,
    acceptance: evaluation.acceptanceFile,
    settings: deps.settings,
    approvals: reviewApprovals,
    mirror,
    profiles: evaluation.bridges.profileAvailability,
  });
  ledger.bind('ApprovalRepository', reviewApprovals, pools.uows.review);
  const accept = new ExactAcceptService(reviewDeps, {
    review: reviewWrite,
    approvals: reviewApprovals,
    changesets,
    units,
    proposals,
    validate: pipeline,
  });

  const unitState = ledger.bind('UnitStatePort', new PgUnitStatePort(), pools.uows.review);
  const dirty = ledger.bind('DreamDirtySet', new PgDreamDirtySet(), pools.uows.review);
  const rejector = ledger.bind('ProposalRejector', new PgProposalRejector(clock), pools.uows.review);
  const contests = new ContestService(reviewDeps, {
    uow: pools.uows.review,
    pending: new PgContestsRepository(),
    units: unitState,
    dirty,
    accept,
    pipeline,
    proposals,
    rejector,
    approvals: reviewApprovals,
    unitReader: units,
  });
  ledger.bind('ContestRegistrar', contests, pools.uows.review);

  const decisions = new DecisionIntelligenceService(reviewDeps, {
    graph: new PgDecisionGraphRepository(),
    pipeline,
    badges: unavailablePort<BadgeInputReader>('Corroboration badges'),
    unitReader: units,
    readPolicy: unavailablePort<DecisionReadPolicy>('Decision read policy'),
  });
  const retraction = ledger.bind('RetractionCascadePort', decisions, pools.uows.review);

  const retrieval = new RetrievalService(
    { ...deps, uow: pools.uows.read },
    {
      index: new PgFilteredCandidatesRepository(),
      cache: new NoRetrievalCache(),
      reranker: unavailablePort<Reranker>('Retrieval reranking'),
      links: new DenyCrossWorkspaceLinks(),
    },
  );
  const probes = ledger.bind(
    'ProbeRetrievalPort',
    new RetrievalProbeAnswerer(
      { retrieve: (callCtx, query) => retrieval.retrieve(callCtx, query) },
      {
        scopes: [],
        minFusedScore: PROBE_MIN_FUSED_SCORE,
        classificationCeiling: KNOWLEDGE_CLASSIFICATION_CEILING,
      },
    ),
    pools.uows.read,
  );

  const sources = ledger.bind('SourceStore', new PgSourceRepository(), pools.ingestUow);
  const dedupeInner = new PgIngestDedupeLookup({ workspaceId: ctx.workspaceId, clock });
  const dedupe = ledger.bind(
    'IngestDedupeLookup',
    new ReadPoolDedupeLookup(dedupeInner, pools.uows.read),
    pools.uows.read,
  );
  const ingest = new IngestService(reviewDeps, {
    ingestUow: pools.ingestUow,
    sources,
    converted,
    ingestSources: new PgIngestSourceRepository(),
    proposals: ledger.bind('IngestProposalReader', new PgIngestProposalReader(), pools.ingestUow),
    scanner: ledger.bind('ClassificationScanner', new PatternClassificationScanner(), null),
    converter: ledger.bind(
      'DocumentConverter',
      new LocalDocumentConverter({
        timeoutMs: CONVERTER_TIMEOUT_MS,
        maxOutputBytes: CONVERTER_MAX_OUTPUT_BYTES,
        countStructure: structureCounts,
      }),
      null,
    ),
    models: ledger.bind('ModelJobs', new RouterIngestModelJobs(models.router, ingestScope), null),
    cache: ledger.bind('ExtractionCache', new PgExtractionCacheRepository(), pools.ingestUow),
    dedupe,
    alerts,
    pipeline,
    probes,
    tuning: evaluation.bridges.tuning,
    contests,
  });

  const backups = ledger.bind(
    'BackupLister',
    new WorkspaceBackupLister(
      new WorkspaceBackupAdapter({
        home: input.config.home,
        projectDirectory: path.resolve(input.slots.corePackDir, '..', '..'),
        clock,
        secretsFor: () => input.secrets,
        registry: NO_OWNER_CREDENTIALS,
      }),
      slug,
    ),
    null,
  );
  const sourceEventPorts = {
    privacyUow: pools.privacyUow,
    events: new PgSourceEventRepository(),
    evidence: new PgEvidenceRepository(),
    units: unitState,
    dirty,
    pipeline,
    purge: ledger.bind('PrivacyPurgePort', new PgPrivacyPurgePort(), pools.privacyUow),
    files: ledger.bind('SourceFileEraser', new FsSourceFileEraser(input.root), null),
    sources,
    retraction,
    unitReader: units,
  };
  const sourceEvents = new SourceEventService(reviewDeps, sourceEventPorts);
  const purge = new PrivacyPurgeService(reviewDeps, {
    ...sourceEventPorts,
    approvals: reviewApprovals,
    backups,
  });

  const dreamDeps: AppDeps = { ...deps, uow: pools.uows.dream };
  const dreamCursor = unavailablePort<DreamSourceCursor>('Dream source cursor');
  const dream = new DreamCoreV2(
    dreamDeps,
    {
      units: unavailablePort<DreamUnitReader>('Dream unit reading'),
      lint: new PgBrainGraphLintRepository(),
      dirty: unavailablePort<DreamDirtyStore>('Dream dirty set'),
      cursor: dreamCursor,
      cache: unavailablePort<DreamModelCache>('Dream model cache'),
      models: unavailablePort<DreamModels>('Dream models'),
      rechecks: ledger.bind('ContestRecheckReader', new PgContestRecheckReader(), pools.uows.dream),
      contestRecheck: ledger.bind('ContestRecheckPort', new ContestRecheckBridge(contests), pools.uows.review),
      triage: unavailablePort<MorningTriageSink>('Morning triage'),
      modelProfile: DREAM_MODEL_PROFILE,
    },
  );

  const dreamRuns = new DreamOrchestratorV2(
    dreamDeps,
    {
      runs: ledger.bind('DreamRunRepository', new PgDreamCheckpointsRepository(), pools.uows.dream),
      cursor: dreamCursor,
      host: unavailablePort<HostConditions>('Host conditions'),
      cloudReplica: unavailablePort<CloudReplicaGate>('Cloud replica gate'),
      spend: unavailablePort<DreamSpendMeter>('Dream spend meter'),
      pipeline,
    },
    dream,
  );

  const library = new LibraryService(reviewDeps, {
    books: new PgLibraryBooksRepository(),
    topics: unavailablePort<TopicViewSource>('Library topic views'),
    renderer: new UnavailableBookRenderer(),
  });

  return {
    flavours,
    pipeline,
    changesets,
    accept,
    contests,
    ingest,
    sourceEvents,
    purge,
    decisions,
    dream,
    dreamRuns,
    library,
    mirror,
    retrieval,
    digest,
    gaps: {
      backups: 'The installation keeps no owner credential per workspace, so backup listing refuses',
      decisionBadges: 'No reader supplies corroboration badge inputs or decision read policy',
      libraryTopics: 'No reader supplies topic pages, so a book that cites units cannot resolve them',
      libraryExport: 'No HTML renderer is composed, so a book cannot be exported',
      dream:
        'Dream runs are recorded and listed, but a run has no unit reader, dirty store, source cursor, model cache, models, triage sink or host snapshot to work with',
    },
  };
}
