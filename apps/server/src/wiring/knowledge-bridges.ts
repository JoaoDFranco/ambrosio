// SPDX-License-Identifier: Apache-2.0
// Bridges of the knowledge context: model-router calls for proposal repair and ingest extraction,
// a retrieval-backed probe answerer, the digest alert sink and the contest re-check hand-off.
// Each method makes one provider call and passes errors through unchanged.

import type { T3ProbeAdapter } from '@ambrosio/app-eval';
import type { EventSink, Logger, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import type {
  ContestRecheckPort,
  ContestService,
  DigestAlertSink,
  ExtractionJob,
  ModelJobs,
  ProbeRetrievalPort,
  ProposalCandidate,
  RepairPort,
  SkippedStep,
  SkippedStepCollector,
  T3ProbeRunner,
  ValidationCheckError,
} from '@ambrosio/app-knowledge';
import type { ModelRouterService } from '@ambrosio/app-platform';
import { createEvent, ok, type Clock, type Result } from '@ambrosio/kernel';
import { ProposalV2Schema, validate, type Classification } from '@ambrosio/schemas';
import type { Tx } from '@ambrosio/app-kit';
import { Type } from '@sinclair/typebox';

import {
  backgroundJob,
  callProvider,
  type ClassifiedRouterScope,
  type RetrievalReader,
  type RouterScope,
} from './bridge-call.js';

export const REPAIR_JOB_TYPE = 'knowledge.repair';
export const INGEST_EXTRACTION_JOB_TYPE = 'ingest.extraction';

const RepairOutputSchema = Type.Object(
  {
    origin: Type.Object({ key: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    proposal: ProposalV2Schema,
  },
  { additionalProperties: false },
);

const ExtractionOutputSchema = Type.Object(
  { candidates: Type.Array(Type.Unknown()) },
  { additionalProperties: false },
);

type KnowledgeRouter = Pick<ModelRouterService, 'run'>;

/** Asks the router for one corrected copy of a candidate that failed a deterministic check. */
export class RouterRepairPort implements RepairPort {
  private readonly router: KnowledgeRouter;
  private readonly scope: ClassifiedRouterScope;

  constructor(router: KnowledgeRouter, scope: ClassifiedRouterScope) {
    this.router = router;
    this.scope = scope;
  }

  async repair(input: {
    readonly candidate: ProposalCandidate;
    readonly checkErrors: readonly ValidationCheckError[];
  }): Promise<Result<ProposalCandidate>> {
    const ran = await callProvider('the proposal repair call', () =>
      this.router.run(
        this.scope.ctx,
        backgroundJob(this.scope, {
          jobType: REPAIR_JOB_TYPE,
          classification: this.scope.classification,
          input: { candidate: input.candidate, checkErrors: input.checkErrors },
        }),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    return validate(RepairOutputSchema, ran.value.output);
  }
}

/** Runs the extraction job of ingestion through the router at the source's classification. */
export class RouterIngestModelJobs implements ModelJobs {
  private readonly router: KnowledgeRouter;
  private readonly scope: RouterScope;

  constructor(router: KnowledgeRouter, scope: RouterScope) {
    this.router = router;
    this.scope = scope;
  }

  async run(input: ExtractionJob): Promise<Result<{ readonly candidates: readonly unknown[] }>> {
    const ran = await callProvider('the extraction call', () =>
      this.router.run(
        this.scope.ctx,
        backgroundJob(this.scope, {
          jobType: INGEST_EXTRACTION_JOB_TYPE,
          classification: input.classification,
          params: { profile: input.profile, schemaId: input.schemaId },
          input: { prompt: input.prompt, schemaId: input.schemaId, inputHash: input.inputHash },
        }),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    return validate(ExtractionOutputSchema, ran.value.output);
  }
}

export type ProbeAnswererOptions = {
  readonly scopes: readonly string[];
  /** A unit counts as an answer when its fused retrieval score reaches this value. */
  readonly minFusedScore: number;
  readonly classificationCeiling: Classification;
};

/** Answers an ingest probe from the units retrieval ranks above the threshold. */
export class RetrievalProbeAnswerer implements ProbeRetrievalPort {
  private readonly retrieval: RetrievalReader;
  private readonly options: ProbeAnswererOptions;

  constructor(retrieval: RetrievalReader, options: ProbeAnswererOptions) {
    this.retrieval = retrieval;
    this.options = options;
  }

  async answer(
    ctx: UseCaseContext,
    question: string,
  ): Promise<Result<{ readonly answered: boolean; readonly unitRefs: readonly string[] }>> {
    const retrieved = await callProvider('the probe retrieval', () =>
      this.retrieval.retrieve(ctx, {
        text: question,
        scopes: this.options.scopes,
        classificationCeiling: this.options.classificationCeiling,
      }),
    );
    if (!retrieved.ok) {
      return retrieved;
    }
    const unitRefs = retrieved.value.hits
      .filter((hit) => hit.scoreTrace.fusedScore >= this.options.minFusedScore)
      .map((hit) => hit.unitKey);
    return ok({ answered: unitRefs.length > 0, unitRefs });
  }
}

export type DigestAlert = Parameters<DigestAlertSink['record']>[1];

export type EventDigestSinkDeps = {
  /** Unit of work of the application pool; the sink never uses the caller's transaction. */
  readonly uow: Pick<UnitOfWork, 'run'>;
  readonly events: EventSink;
  readonly clock: Clock;
  readonly logger: Pick<Logger, 'warn'>;
  /** The system component that raises the alert. */
  readonly actor: string;
};

function isSkippedStep(input: DigestAlert | SkippedStep): input is SkippedStep {
  return 'step' in input;
}

/**
 * Publishes one event per alert in its own transaction, so a caller that rolls back keeps the
 * alert, and a publish failure is logged instead of failing the caller.
 */
export class EventDigestSink implements DigestAlertSink, SkippedStepCollector {
  private readonly deps: EventDigestSinkDeps;

  constructor(deps: EventDigestSinkDeps) {
    this.deps = deps;
  }

  async record(_tx: Tx, input: DigestAlert | SkippedStep): Promise<Result<void>> {
    const payload = isSkippedStep(input)
      ? { alert: 'pipeline.skipped_step', step: input.step, detail: input.reason, at: input.at }
      : { alert: input.kind, sourceId: input.sourceId ?? null, detail: input.detail };
    const aggregateId = isSkippedStep(input) ? input.step : (input.sourceId ?? input.kind);
    try {
      const event = createEvent(
        {
          type: 'maintenance.report',
          aggregate: 'digest',
          aggregateId,
          payload,
          actor: this.deps.actor,
        },
        this.deps.clock,
      );
      await this.deps.uow.run((tx) => this.deps.events.append(tx, [event]));
    } catch (cause) {
      this.deps.logger.warn('a digest alert could not be published', {
        alert: payload.alert,
        message: cause instanceof Error ? cause.message : 'unknown failure',
      });
    }
    return ok(undefined);
  }
}

/** Hands the Dream re-check of an incumbent to the contest service. */
export class ContestRecheckBridge implements ContestRecheckPort {
  private readonly contests: Pick<ContestService, 'recordRecheck'>;

  constructor(contests: Pick<ContestService, 'recordRecheck'>) {
    this.contests = contests;
  }

  recordRecheck(
    ctx: UseCaseContext,
    input: { readonly contestId: string; readonly incumbentHolds: boolean },
  ): Promise<Result<{ readonly state: 'pending' | 'rejected' | 'opened' }>> {
    return callProvider('the contest re-check', () => this.contests.recordRecheck(ctx, input));
  }
}

/** Runs the retirement probes through the zero-shot adapter, under the workspace context it was built for. */
export class T3ProbeBridge implements T3ProbeRunner {
  private readonly adapter: Pick<T3ProbeAdapter, 'runZeroShot'>;
  private readonly ctx: UseCaseContext;

  constructor(adapter: Pick<T3ProbeAdapter, 'runZeroShot'>, ctx: UseCaseContext) {
    this.adapter = adapter;
    this.ctx = ctx;
  }

  runZeroShot(
    input: Parameters<T3ProbeRunner['runZeroShot']>[0],
  ): ReturnType<T3ProbeRunner['runZeroShot']> {
    return callProvider('the zero-shot probe run', () =>
      this.adapter.runZeroShot(this.ctx, {
        unitId: input.unitId,
        unitBody: input.unitBody,
        unitBodySha256: input.unitBodySha256,
        probes: input.probes.map((probe) => ({
          probeId: probe.id,
          question: probe.prompt,
          expected: probe.expected,
        })),
        modelProfile: input.modelProfile,
      }),
    );
  }
}

export type KnowledgeBridgeDeps = {
  readonly router: KnowledgeRouter;
  readonly repairScope: ClassifiedRouterScope;
  readonly ingestScope: RouterScope;
  readonly retrieval: RetrievalReader;
  readonly probe: ProbeAnswererOptions;
  readonly digest: EventDigestSinkDeps;
  readonly contests: Pick<ContestService, 'recordRecheck'>;
  readonly t3: {
    readonly adapter: Pick<T3ProbeAdapter, 'runZeroShot'>;
    readonly ctx: UseCaseContext;
  };
};

export type KnowledgeBridges = {
  readonly repair: RepairPort;
  readonly ingestModels: ModelJobs;
  readonly probeAnswerer: ProbeRetrievalPort;
  readonly digestAlerts: DigestAlertSink;
  readonly skippedSteps: SkippedStepCollector;
  readonly contestRecheck: ContestRecheckPort;
  readonly t3Probes: T3ProbeRunner;
};

export function createKnowledgeBridges(deps: KnowledgeBridgeDeps): KnowledgeBridges {
  const digest = new EventDigestSink(deps.digest);
  return {
    repair: new RouterRepairPort(deps.router, deps.repairScope),
    ingestModels: new RouterIngestModelJobs(deps.router, deps.ingestScope),
    probeAnswerer: new RetrievalProbeAnswerer(deps.retrieval, deps.probe),
    digestAlerts: digest,
    skippedSteps: digest,
    contestRecheck: new ContestRecheckBridge(deps.contests),
    t3Probes: new T3ProbeBridge(deps.t3.adapter, deps.t3.ctx),
  };
}
