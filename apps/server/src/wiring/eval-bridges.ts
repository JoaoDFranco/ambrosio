// SPDX-License-Identifier: Apache-2.0
// Bridges of the evaluation context: arm context from the retrieval service, answers and judge
// labels from the model router, the gate's model profile availability and the confirmed-probe
// sink into the golden set. Each method makes one provider call; the router classes are wiring
// adapters because they only map one service call and do no I/O of their own.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  ArmAnswer,
  ArmContextPort,
  ArmInput,
  ContextPack,
  EvalAnswerModel,
  GateView,
  GoldSpan,
  GoldenDraftInput,
  JudgePort,
  JudgeVerdict,
  LockedModelParams,
  PolicyBundleRef,
  SandboxHandle,
} from '@ambrosio/app-eval';
import type { EvalTuningSink, ModelProfileAvailability } from '@ambrosio/app-knowledge';
import type { PolicyBundleForInput, PolicyService } from '@ambrosio/app-packs';
import type { ModelRouterService } from '@ambrosio/app-platform';
import {
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  toIso,
  type Clock,
  type Result,
} from '@ambrosio/kernel';
import {
  SupportLabelSchema,
  validate,
  type Classification,
  type GoldenStratum,
  type ModelProvider,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

import {
  backgroundJob,
  callProvider,
  remoteTokensOf,
  type ClassifiedRouterScope,
  type RetrievalReader,
  type RetrievedUnit,
} from './bridge-call.js';

export const EVAL_ANSWER_JOB_TYPE = 'eval.answer';
export const EVAL_JUDGE_JOB_TYPE = 'eval.judge';
export const GATE_JOB_TYPE = 'changeset.gate';

const AnswerOutputSchema = Type.Object(
  {
    text: Type.String(),
    citations: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const VerdictOutputSchema = Type.Object(
  {
    label: SupportLabelSchema,
    confidence: Type.Number({ minimum: 0, maximum: 1 }),
  },
  { additionalProperties: true },
);

const SPAN_LOCATOR = /^gh:([^/]+\/[^@]+)@([0-9a-f]{7,40}):([^#]+)#L(\d+)-L(\d+)$/;

/** A model profile as the router resolves it. */
export type ResolvedModelProfile = {
  readonly profileId: string;
  readonly kind: ModelProvider;
  readonly modelId: string;
  readonly maxOutputTokens: number;
};

/** Looks model profiles up by id or by the job type the router would run on them. */
export interface ModelProfileCatalog {
  byId(profileId: string): Promise<Result<ResolvedModelProfile | null>>;
  forJobType(jobType: string): Promise<Result<ResolvedModelProfile | null>>;
}

/** Reads one file as it was at a commit; the container backs it with the git adapter. */
export interface GitFileReader {
  readFileAtCommit(input: {
    readonly repo: string;
    readonly commit: string;
    readonly path: string;
  }): Promise<Result<string>>;
}

/** The golden set's drafting call; the golden set service satisfies it directly. */
export interface GoldenDrafter {
  draft(ctx: UseCaseContext, input: GoldenDraftInput): Promise<Result<unknown>>;
}

/** Tells whether a probe for the proposal was drafted before. */
export interface DraftedProbeLookup {
  has(ctx: UseCaseContext, proposalId: string): Promise<Result<boolean>>;
}

/** Retrieval over one replayed brain: the service the container builds for a sandbox or a gate view. */
export type EvalRetrieval = RetrievalReader;

export interface EvalRetrievalFactory {
  forSandbox(handle: SandboxHandle): EvalRetrieval;
  forGate(view: GateView): EvalRetrieval;
}

export type EvalRouter = Pick<ModelRouterService, 'run'>;

export type EvalRouterScope = ClassifiedRouterScope;

/** Answers questions through the router; the profile decides whether a remote model is used. */
export class RouterEvalAnswerModel implements EvalAnswerModel {
  private readonly router: EvalRouter;
  private readonly catalog: ModelProfileCatalog;
  private readonly policy: Pick<ArmContextPort, 'policyBundle'>;
  private readonly scope: EvalRouterScope;

  constructor(
    router: EvalRouter,
    catalog: ModelProfileCatalog,
    policy: Pick<ArmContextPort, 'policyBundle'>,
    scope: EvalRouterScope,
  ) {
    this.router = router;
    this.catalog = catalog;
    this.policy = policy;
    this.scope = scope;
  }

  async answer(input: ArmInput, params: LockedModelParams): Promise<Result<ArmAnswer>> {
    const ran = await callProvider('the evaluation answer call', () =>
      this.router.run(
        this.scope.ctx,
        backgroundJob(this.scope, {
          jobType: EVAL_ANSWER_JOB_TYPE,
          classification: this.scope.classification,
          params: {
            modelId: params.modelId,
            temperature: params.temperature,
            maxOutputTokens: params.maxOutputTokens,
            policyBundleHash: params.policyBundleHash,
          },
          input: {
            arm: input.arm,
            questionId: input.question.id,
            question: input.question.question,
            policy: input.policy.text,
            context: input.context.map((item) => ({ ref: item.ref, text: item.text })),
          },
        }),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    const output = validate(AnswerOutputSchema, ran.value.output);
    if (!output.ok) {
      return output;
    }
    return ok({
      text: output.value.text,
      citations: output.value.citations,
      remoteTokens: remoteTokensOf(ran.value),
      latencyMs: ran.value.latencyMs,
    });
  }

  async paramsFor(profileId: string): Promise<Result<LockedModelParams>> {
    const profile = await callProvider('the model profile lookup', () =>
      this.catalog.byId(profileId),
    );
    if (!profile.ok) {
      return profile;
    }
    if (profile.value === null) {
      return err(appError('not_found', 'The model profile is not configured.', { profileId }));
    }
    const bundle = await callProvider('the policy bundle lookup', () => this.policy.policyBundle());
    if (!bundle.ok) {
      return bundle;
    }
    return ok({
      modelId: profile.value.modelId,
      temperature: 0,
      maxOutputTokens: profile.value.maxOutputTokens,
      policyBundleHash: bundle.value.hash,
    });
  }
}

/** Labels one claim against its evidence through the router; calibration is the runner's concern. */
export class RouterJudge implements JudgePort {
  private readonly router: EvalRouter;
  private readonly scope: EvalRouterScope;

  constructor(router: EvalRouter, scope: EvalRouterScope) {
    this.router = router;
    this.scope = scope;
  }

  async label(
    claim: string,
    evidence: readonly string[],
    profile: string,
  ): Promise<Result<JudgeVerdict>> {
    const ran = await callProvider('the judge call', () =>
      this.router.run(
        this.scope.ctx,
        backgroundJob(this.scope, {
          jobType: EVAL_JUDGE_JOB_TYPE,
          classification: this.scope.classification,
          params: { profile },
          input: { claim, evidence, profile },
        }),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    const verdict = validate(VerdictOutputSchema, ran.value.output);
    if (!verdict.ok) {
      return verdict;
    }
    return ok({
      label: verdict.value.label,
      confidence: verdict.value.confidence,
      remoteTokens: remoteTokensOf(ran.value),
    });
  }
}

/** Reports whether the router has a profile for the gate's job type and whether it runs locally. */
export class RouterModelProfileAvailability implements ModelProfileAvailability {
  private readonly catalog: Pick<ModelProfileCatalog, 'forJobType'>;

  constructor(catalog: Pick<ModelProfileCatalog, 'forJobType'>) {
    this.catalog = catalog;
  }

  async check(): Promise<
    Result<{
      readonly usable: boolean;
      readonly allLocal: boolean;
      readonly profileId: string | null;
    }>
  > {
    const profile = await callProvider('the gate profile lookup', () =>
      this.catalog.forJobType(GATE_JOB_TYPE),
    );
    if (!profile.ok) {
      return profile;
    }
    return ok({
      usable: profile.value !== null,
      allLocal: profile.value?.kind === 'local',
      profileId: profile.value?.profileId ?? null,
    });
  }
}

/** Turns a confirmed ingest probe into one drafted golden question, once per proposal. */
export class EvalTuningBridge implements EvalTuningSink {
  private readonly golden: GoldenDrafter;
  private readonly drafted: DraftedProbeLookup;
  private readonly clock: Pick<Clock, 'now'>;
  private readonly stratum: GoldenStratum;

  constructor(
    golden: GoldenDrafter,
    drafted: DraftedProbeLookup,
    clock: Pick<Clock, 'now'>,
    stratum: GoldenStratum,
  ) {
    this.golden = golden;
    this.drafted = drafted;
    this.clock = clock;
    this.stratum = stratum;
  }

  async addConfirmedProbe(
    ctx: UseCaseContext,
    probe: {
      readonly proposalId: string;
      readonly question: string;
      readonly sourceId: string;
      readonly expectedUnitRefs: readonly string[];
    },
  ): Promise<Result<{ readonly added: boolean }>> {
    const seen = await callProvider('the drafted probe lookup', () =>
      this.drafted.has(ctx, probe.proposalId),
    );
    if (!seen.ok) {
      return seen;
    }
    if (seen.value) {
      return ok({ added: false });
    }
    const drafted = await callProvider('the golden question draft', () =>
      this.golden.draft(ctx, {
        stratum: this.stratum,
        scope: probe.sourceId,
        asOf: toIso(this.clock.now()),
        origin: 'ingest-probe',
        question: probe.question,
        goldUnitKeys: [...probe.expectedUnitRefs],
        goldEvidence: [],
        sourceProposalId: probe.proposalId,
      }),
    );
    if (!drafted.ok) {
      return drafted;
    }
    return ok({ added: true });
  }
}

export type EvalArmContextDeps = {
  readonly ctx: UseCaseContext;
  readonly retrieval: EvalRetrievalFactory;
  readonly git: GitFileReader;
  readonly policy: Pick<PolicyService, 'bundleFor'>;
  readonly policyInput: PolicyBundleForInput;
  readonly scopes: readonly string[];
  readonly classificationCeiling: Classification;
  readonly countTokens: (text: string) => number;
};

function packOf(
  hits: readonly RetrievedUnit[],
  countTokens: (text: string) => number,
): ContextPack {
  const items = hits.map((hit) => ({
    ref: `${hit.unitKey}@${hit.rev}`,
    text: hit.statement,
    unitKey: hit.unitKey,
    score: hit.scoreTrace.fusedScore,
  }));
  return {
    items,
    manifestKeys: items.map((item) => item.unitKey),
    tokens: items.reduce((sum, item) => sum + countTokens(item.text), 0),
    packHash: sha256Hex(canonicalJson(items.map((item) => [item.ref, item.text]))),
  };
}

/** Context for the eval arms: retrieval over the replayed brain, gold spans from git, the run's policy. */
export class EvalArmContextBridge implements ArmContextPort {
  private readonly deps: EvalArmContextDeps;

  constructor(deps: EvalArmContextDeps) {
    this.deps = deps;
  }

  async treatment(
    q: Parameters<ArmContextPort['treatment']>[0],
    h: SandboxHandle,
  ): Promise<Result<ContextPack>> {
    const retrieved = await callProvider('the treatment retrieval', () =>
      this.deps.retrieval.forSandbox(h).retrieve(this.deps.ctx, {
        text: q.question,
        scopes: this.deps.scopes,
        asOf: q.asOf,
        classificationCeiling: this.deps.classificationCeiling,
      }),
    );
    if (!retrieved.ok) {
      return retrieved;
    }
    return ok(packOf(retrieved.value.hits, this.deps.countTokens));
  }

  async treatmentForGate(
    q: Parameters<ArmContextPort['treatmentForGate']>[0],
    view: GateView,
  ): Promise<Result<ContextPack>> {
    const retrieved = await callProvider('the gate retrieval', () =>
      this.deps.retrieval.forGate(view).retrieve(this.deps.ctx, {
        text: q.question,
        scopes: this.deps.scopes,
        watermark: view.watermark,
        classificationCeiling: this.deps.classificationCeiling,
      }),
    );
    if (!retrieved.ok) {
      return retrieved;
    }
    return ok(packOf(retrieved.value.hits, this.deps.countTokens));
  }

  async goldSpans(locators: readonly string[]): Promise<Result<readonly GoldSpan[]>> {
    const spans: GoldSpan[] = [];
    for (const locator of locators) {
      const parsed = SPAN_LOCATOR.exec(locator);
      if (parsed === null) {
        return err(appError('validation_failed', 'The span locator is malformed.', { locator }));
      }
      const [, repo = '', commit = '', path = '', first = '', last = ''] = parsed;
      const file = await callProvider('the gold span read', () =>
        this.deps.git.readFileAtCommit({ repo, commit, path }),
      );
      if (!file.ok) {
        return file;
      }
      const lines = file.value.split('\n');
      const from = Number(first);
      const to = Number(last);
      if (from < 1 || to < from || to > lines.length) {
        return err(appError('validation_failed', 'The span lies outside the file.', { locator }));
      }
      const text = lines.slice(from - 1, to).join('\n');
      spans.push({ locator, text, spanSha256: sha256Hex(text) });
    }
    return ok(spans);
  }

  async policyBundle(): Promise<Result<PolicyBundleRef>> {
    const bundle = await callProvider('the policy bundle compile', () =>
      this.deps.policy.bundleFor(this.deps.ctx, this.deps.policyInput),
    );
    if (!bundle.ok) {
      return bundle;
    }
    return ok({
      hash: bundle.value.bundleHash,
      text: [...bundle.value.rules, ...bundle.value.conventions].join('\n'),
    });
  }
}

export type EvalBridgeDeps = EvalArmContextDeps & {
  readonly router: EvalRouter;
  readonly profiles: ModelProfileCatalog;
  readonly routerScope: EvalRouterScope;
  readonly golden: GoldenDrafter;
  readonly drafted: DraftedProbeLookup;
  readonly clock: Pick<Clock, 'now'>;
  readonly probeStratum: GoldenStratum;
};

export type EvalBridges = {
  readonly armContext: ArmContextPort;
  readonly answerModel: EvalAnswerModel;
  readonly judge: JudgePort;
  readonly profileAvailability: ModelProfileAvailability;
  readonly tuning: EvalTuningSink;
};

export function createEvalBridges(deps: EvalBridgeDeps): EvalBridges {
  const armContext = new EvalArmContextBridge(deps);
  return {
    armContext,
    answerModel: new RouterEvalAnswerModel(
      deps.router,
      deps.profiles,
      armContext,
      deps.routerScope,
    ),
    judge: new RouterJudge(deps.router, deps.routerScope),
    profileAvailability: new RouterModelProfileAvailability(deps.profiles),
    tuning: new EvalTuningBridge(deps.golden, deps.drafted, deps.clock, deps.probeStratum),
  };
}
