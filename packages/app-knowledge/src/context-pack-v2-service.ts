// SPDX-License-Identifier: Apache-2.0
// Context compilation on the v2 pipeline: a budgeted, classification-gated and hashed manifest
// with ordered sections, ephemeral freshness marks, coverage questions and citation checks.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  compileContextPack,
  packUseAlert,
  packUseRatio,
  validateClaims,
  type AgentClaim,
  type ChangeRecord,
  type CitationReport,
  type ContextModelClass,
  type PackUnit,
} from '@ambrosio/domain-knowledge';
import {
  addDays,
  appError,
  err,
  estimateTokens,
  hashPayload,
  ok,
  sha256Hex,
  toIso,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { ContextItemV2, ContextManifest, ContextManifestV2 } from '@ambrosio/schemas';

import type { PackBlock, ContextPorts } from './ports/retrieval';
import { proposalKindForOp } from './proposals';
import { RetrievalService, type RetrievalHit, type RetrievalQuery } from './retrieval-v2-service';
import type { ProposalCandidate } from './validated-proposal-pipeline';

/** Marks a unit that exists only as a machine proposal nobody confirmed. */
export const UNCONFIRMED_FLAG = '[UNCONFIRMED]';
const DISPUTED_FLAG = '[DISPUTED]';
const STALE_FLAG = '[STALE]';
const CONTRADICTS_FLAG = '[CONTRADICTS]';
const PACK_USE_WINDOW_DAYS = 7;
const QUESTION_FLAVOUR = 'core/question';
const CITATION_PATTERN = /\[([^[\]]+)\]/g;
const SUCCESSOR_PATTERN = /@r\d+$/;

export type UnitRef = { readonly ref: string; readonly text: string };

export type StepContextRequest = {
  readonly stepId: string;
  readonly workItemId: string;
  readonly agentKey: string;
  readonly modelClass: ContextModelClass;
  readonly taskSpec: string;
  readonly dossierParts: readonly {
    readonly id: string;
    readonly hash: string;
    readonly text: string;
  }[];
  readonly artifacts: readonly { readonly ref: string; readonly text: string }[];
  readonly policyBundle: {
    readonly hash: string;
    readonly text: string;
    readonly lockedT1: readonly UnitRef[];
  };
  readonly rubrics: readonly { readonly ref: string; readonly text: string }[];
  readonly skills: readonly { readonly ref: string; readonly text: string }[];
  /** Descriptions of path prefixes; the most specific one is packed once per covered prefix. */
  readonly scopeDescriptions?: readonly {
    readonly prefix: string;
    readonly ref: string;
    readonly text: string;
  }[];
  readonly query: RetrievalQuery;
  readonly previousWatermark?: number;
  readonly watermark?: number;
  readonly asOf?: Iso8601;
  readonly baseCommit?: string;
  readonly repo?: string;
};

export type CompiledContext = {
  readonly manifest: ContextManifestV2;
  readonly blocks: readonly PackBlock[];
  readonly rendered: string;
};

export type ToolCallRecord = { readonly id: string; readonly tool: string };

type ExtraItem = {
  readonly item: ContextItemV2;
  readonly block: PackBlock;
};

function uuidFrom(seed: string): string {
  const hex = sha256Hex(seed);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function unitRefOf(hit: Pick<RetrievalHit, 'unitKey' | 'rev'>): string {
  return `${hit.unitKey}@r${hit.rev}`;
}

function unitFlags(hit: RetrievalHit): readonly string[] {
  const flags: string[] = [];
  if (hit.machineOnly) {
    flags.push(UNCONFIRMED_FLAG);
  }
  if (hit.disputed) {
    flags.push(DISPUTED_FLAG);
  }
  if (hit.stale) {
    flags.push(STALE_FLAG);
  }
  if (hit.contradictsLabel) {
    flags.push(CONTRADICTS_FLAG);
  }
  return flags;
}

function unitText(hit: RetrievalHit): string {
  return hit.successor === null
    ? hit.statement
    : `${hit.statement}\nsuperseded-by ${hit.successor.key}@r${hit.successor.revision}`;
}

function claimsOf(output: string): readonly AgentClaim[] {
  const claims: AgentClaim[] = [];
  output.split('\n').forEach((line, index) => {
    const text = line.trim();
    if (text.length === 0) {
      return;
    }
    const citations = [...text.matchAll(CITATION_PATTERN)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1].trim()],
    );
    claims.push({ id: `claim-${index + 1}`, text, citations });
  });
  return claims;
}

function asClaimManifest(manifest: ContextManifestV2): ContextManifest {
  return {
    stepId: manifest.stepId,
    budgetTokens: manifest.budgetTokens,
    usedTokens: manifest.usedTokens,
    items: manifest.items.map((item) => ({
      type: 'reference',
      ref: item.ref,
      tokens: item.tokens,
    })),
    hash: manifest.hash,
  };
}

function unitKeyOf(ref: string): string {
  return ref.replace(SUCCESSOR_PATTERN, '');
}

export class ContextCompilerService {
  private readonly deps: AppDeps;
  private readonly ports: ContextPorts;
  private readonly retrieval: RetrievalService;

  constructor(deps: AppDeps, ports: ContextPorts) {
    this.deps = deps;
    this.ports = ports;
    this.retrieval = new RetrievalService(deps, ports);
  }

  async compile(ctx: UseCaseContext, req: StepContextRequest): Promise<Result<CompiledContext>> {
    const maxTokens = this.deps.settings.get('brain.pack.maxTokens');
    const maxUnits = this.deps.settings.get('brain.pack.maxUnits');
    const coverageThreshold = this.deps.settings.get('brain.pack.coverageThreshold');
    const counter = { excluded: 0 };

    const gated = (ref: string, text: string): Result<boolean> => {
      const checked = this.ports.gate.check({ ref, text, declared: null });
      if (!checked.ok) {
        return checked;
      }
      if (!checked.value.allowed) {
        counter.excluded += 1;
      }
      return ok(checked.value.allowed);
    };

    const spec = gated(`task:${req.workItemId}`, req.taskSpec);
    if (!spec.ok) {
      return spec;
    }
    const policy = gated(req.policyBundle.hash, req.policyBundle.text);
    if (!policy.ok) {
      return policy;
    }
    if (!spec.value || !policy.value) {
      return err(
        appError('forbidden', 'the task spec and the policy bundle must be allowed in prompts'),
      );
    }

    const extras: ExtraItem[] = [
      this.extra('spec', `task:${req.workItemId}`, 'task spec', req.taskSpec),
    ];
    const optional: readonly {
      readonly type: 'dossier' | 'spec';
      readonly ref: string;
      readonly reason: string;
      readonly text: string;
    }[] = [
      ...req.dossierParts.map((part) => ({
        type: 'dossier' as const,
        ref: part.id,
        reason: `dossier part ${part.hash}`,
        text: part.text,
      })),
      ...req.artifacts.map((artifact) => ({
        type: 'dossier' as const,
        ref: artifact.ref,
        reason: 'artifact',
        text: artifact.text,
      })),
      ...req.rubrics.map((rubric) => ({
        type: 'spec' as const,
        ref: rubric.ref,
        reason: 'rubric',
        text: rubric.text,
      })),
      ...req.skills.map((skill) => ({
        type: 'spec' as const,
        ref: skill.ref,
        reason: 'skill',
        text: skill.text,
      })),
    ];
    for (const entry of optional) {
      const allowed = gated(entry.ref, entry.text);
      if (!allowed.ok) {
        return allowed;
      }
      if (allowed.value) {
        extras.push(this.extra(entry.type, entry.ref, entry.reason, entry.text));
      }
    }

    const bags = await this.bagItems(ctx, req, gated);
    if (!bags.ok) {
      return bags;
    }
    extras.push(...bags.value);

    const t1: { ref: string; text: string }[] = [];
    for (const principle of req.policyBundle.lockedT1) {
      const allowed = gated(principle.ref, principle.text);
      if (!allowed.ok) {
        return allowed;
      }
      if (allowed.value) {
        t1.push({ ref: principle.ref, text: principle.text });
      }
    }
    const scopes: { prefix: string; ref: string; text: string }[] = [];
    for (const scope of req.scopeDescriptions ?? []) {
      const allowed = gated(scope.ref, scope.text);
      if (!allowed.ok) {
        return allowed;
      }
      if (allowed.value) {
        scopes.push({ prefix: scope.prefix, ref: scope.ref, text: scope.text });
      }
    }

    const retrieved = await this.retrieval.retrieve(ctx, {
      ...req.query,
      ...(req.watermark !== undefined ? { watermark: req.watermark } : {}),
      ...(req.asOf !== undefined ? { asOf: req.asOf } : {}),
    });
    if (!retrieved.ok) {
      return retrieved;
    }
    const { hits, watermark, shaped } = retrieved.value;

    const kept: RetrievalHit[] = [];
    for (const hit of hits) {
      const checked = this.ports.gate.check({
        ref: unitRefOf(hit),
        text: hit.statement,
        declared: hit.classification,
      });
      if (!checked.ok) {
        return checked;
      }
      if (checked.value.allowed) {
        kept.push(hit);
      } else {
        counter.excluded += 1;
      }
    }

    const mismatched = await this.changedAnchors(req, kept);
    const changes = await this.changesSince(ctx, req, watermark);

    const reserved = extras.reduce((sum, entry) => sum + entry.item.tokens, 0);
    const budgetTokens = maxTokens - reserved;
    if (budgetTokens < 0) {
      return err(
        appError('budget_exceeded', 'the mandatory context exceeds the context budget', {
          usedTokens: reserved,
          budgetTokens: maxTokens,
        }),
      );
    }

    const packUnits: PackUnit[] = kept.map((hit) => ({
      ref: unitRefOf(hit),
      tokens: estimateTokens(unitText(hit)),
      reason: `retrieved with fused score ${hit.scoreTrace.fusedScore.toFixed(6)}`,
      concepts: hit.concepts,
      flags: unitFlags(hit),
      scoreTrace: hit.scoreTrace,
      successor: hit.successor,
      originBrain: hit.originBrain,
    }));
    const unitAnchors = new Map(kept.map((hit) => [unitRefOf(hit), hit]));

    const compiled = compileContextPack({
      stepId: req.stepId,
      workItemId: req.workItemId,
      budgetTokens,
      maxUnits,
      coverageThreshold,
      policyBundle: {
        ref: req.policyBundle.hash,
        tokens: estimateTokens(req.policyBundle.text),
      },
      t1: t1.map((principle) => ({
        ref: principle.ref,
        tokens: estimateTokens(principle.text),
      })),
      scopeDescriptions: scopes.map((scope) => ({
        prefix: scope.prefix,
        ref: scope.ref,
        tokens: estimateTokens(scope.text),
      })),
      coveredPrefixes: req.query.touchedPaths ?? [],
      changes,
      units: packUnits,
      anchorMismatches: mismatched,
      shaped,
      watermark,
      baseCommit: req.baseCommit ?? null,
      brainsMounted: [
        ...new Set(kept.flatMap((hit) => (hit.originBrain === null ? [] : [hit.originBrain]))),
      ],
      restrictedExcluded: counter.excluded,
    });
    if (!compiled.ok) {
      return compiled;
    }

    const base = compiled.value.manifest;
    const head = base.items.filter((item) => item.type !== 'unit');
    const unitItems = base.items.filter((item) => item.type === 'unit');
    const items: ContextItemV2[] = [...head, ...extras.map((entry) => entry.item), ...unitItems];
    const { hash: compiledHash, ...baseBody } = base;
    void compiledHash;
    const body: Omit<ContextManifestV2, 'hash'> = {
      ...baseBody,
      budgetTokens: maxTokens,
      usedTokens: base.usedTokens + reserved,
      items,
    };
    // The step id names the consumer, not the content, so it stays out of the hash: steps that
    // share a watermark and inputs receive the same hash.
    const { stepId: consumerStepId, ...hashedBody } = body;
    void consumerStepId;
    const manifest: ContextManifestV2 = { ...body, hash: hashPayload(hashedBody) };

    const texts = new Map<string, string>();
    texts.set(req.policyBundle.hash, req.policyBundle.text);
    for (const principle of t1) {
      texts.set(principle.ref, principle.text);
    }
    for (const scope of scopes) {
      texts.set(scope.ref, scope.text);
    }
    const extraBlocks = new Map(extras.map((entry) => [entry.item.ref, entry.block]));
    const blocks: PackBlock[] = [];
    let changesPlaced = false;
    const placeChanges = (): void => {
      if (!changesPlaced && manifest.changesSinceLastRun.length > 0) {
        blocks.push({
          kind: 'changes',
          ref: 'changes-since-last-run',
          flags: [],
          text: manifest.changesSinceLastRun.join('\n'),
        });
      }
      changesPlaced = true;
    };
    for (const item of manifest.items) {
      if (item.type === 'unit') {
        placeChanges();
        const hit = unitAnchors.get(item.ref);
        blocks.push({
          kind: 'unit',
          ref: item.ref,
          flags: item.flags,
          text: hit === undefined ? '' : unitText(hit),
        });
        continue;
      }
      const extra = extraBlocks.get(item.ref);
      if (
        extra !== undefined &&
        (item.type === 'spec' || item.type === 'dossier' || item.type === 'bag')
      ) {
        blocks.push(extra);
        continue;
      }
      blocks.push({
        kind: item.type,
        ref: item.ref,
        flags: item.flags,
        text: texts.get(item.ref) ?? '',
      });
    }
    placeChanges();
    if (manifest.coverage.missingConcepts.length > 0) {
      blocks.push({
        kind: 'coverage',
        ref: 'coverage',
        flags: [],
        text: [
          manifest.coverage.gapInstruction ?? '',
          `Missing: ${manifest.coverage.missingConcepts.join(', ')}`,
        ]
          .filter((line) => line.length > 0)
          .join('\n'),
      });
    }

    await this.openQuestions(ctx, req, compiled.value.questionUnits);

    return ok({ manifest, blocks, rendered: this.ports.renderer.render(blocks) });
  }

  validateCitations(
    manifest: ContextManifestV2,
    toolLog: readonly ToolCallRecord[],
    output: string,
  ): Result<CitationReport> {
    const checked = validateClaims(
      claimsOf(output),
      asClaimManifest(manifest),
      new Set(toolLog.map((call) => call.id)),
    );
    return ok(checked.ok ? { issues: [] } : checked.error);
  }

  async recordPackUse(
    ctx: UseCaseContext,
    input: {
      readonly stepId: string;
      readonly manifest: ContextManifestV2;
      readonly citedKeys: readonly string[];
    },
  ): Promise<Result<{ ratio: number; alert: boolean }>> {
    void ctx;
    const packed = input.manifest.items
      .filter((item) => item.type === 'unit')
      .map((item) => unitKeyOf(item.ref));
    const ratio = packUseRatio(input.citedKeys.map(unitKeyOf), packed);
    const now = this.deps.clock.now();
    const at = toIso(now);
    try {
      const recorded = await this.deps.uow.run((tx) =>
        this.ports.packUse.record(tx, { stepId: input.stepId, at, ratio }),
      );
      if (!recorded.ok) {
        this.deps.logger.warn('pack use write failed', { code: recorded.error.code });
      }
    } catch (error) {
      this.deps.logger.warn('pack use write threw', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const recentStart = toIso(addDays(now, -PACK_USE_WINDOW_DAYS));
    const priorStart = toIso(addDays(now, -2 * PACK_USE_WINDOW_DAYS));
    const medians = await this.deps.uow.read(async (tx) => {
      const recent = await this.ports.packUse.medianSince(tx, recentStart);
      if (!recent.ok) {
        return recent;
      }
      const prior = await this.ports.packUse.medianSince(tx, priorStart, recentStart);
      if (!prior.ok) {
        return prior;
      }
      return ok({ recent: recent.value, prior: prior.value });
    });
    if (!medians.ok) {
      this.deps.logger.warn('pack use medians unavailable', { code: medians.error.code });
      return ok({ ratio, alert: false });
    }
    const { recent, prior } = medians.value;
    const alert = recent !== null && prior !== null && packUseAlert([recent], prior);
    return ok({ ratio, alert });
  }

  private extra(
    type: 'spec' | 'dossier' | 'bag',
    ref: string,
    reason: string,
    text: string,
    flags: readonly string[] = [],
  ): ExtraItem {
    return {
      item: { type, ref, reason, tokens: estimateTokens(text), flags: [...flags] },
      block: { kind: type, ref, flags: [...flags], text },
    };
  }

  private async bagItems(
    ctx: UseCaseContext,
    req: StepContextRequest,
    gated: (ref: string, text: string) => Result<boolean>,
  ): Promise<Result<readonly ExtraItem[]>> {
    if (!this.deps.toggles.isOn('bags.enabled')) {
      return ok([]);
    }
    const includeCandidates = this.deps.toggles.isOn('bags.useCandidates');
    const budget = this.deps.settings.get('bags.tokenBudgetPerStep');
    const looked = await this.deps.uow.read((tx) =>
      this.ports.bags.forStep(tx, {
        agentKey: req.agentKey,
        scope: req.query.scopes[0] ?? ctx.workspaceId,
        includeCandidates,
      }),
    );
    if (!looked.ok) {
      this.deps.logger.warn('bag lookup failed; packing without bags', {
        code: looked.error.code,
      });
      return ok([]);
    }
    const items: ExtraItem[] = [];
    let used = 0;
    for (const reference of looked.value.references) {
      if (reference.unconfirmed && !includeCandidates) {
        continue;
      }
      if (used + reference.tokens > budget) {
        continue;
      }
      const allowed = gated(reference.ref, reference.text);
      if (!allowed.ok) {
        return allowed;
      }
      if (!allowed.value) {
        continue;
      }
      used += reference.tokens;
      items.push({
        item: {
          type: 'bag',
          ref: reference.ref,
          reason: `bag snapshot ${looked.value.snapshotHash}`,
          tokens: reference.tokens,
          flags: reference.unconfirmed ? [UNCONFIRMED_FLAG] : [],
        },
        block: {
          kind: 'bag',
          ref: reference.ref,
          flags: reference.unconfirmed ? [UNCONFIRMED_FLAG] : [],
          text: reference.text,
        },
      });
    }
    return ok(items);
  }

  private async changedAnchors(
    req: StepContextRequest,
    hits: readonly RetrievalHit[],
  ): Promise<ReadonlySet<string>> {
    if (req.baseCommit === undefined || req.repo === undefined) {
      return new Set();
    }
    const anchors = hits.flatMap((hit) =>
      hit.anchors.map((anchor) => ({
        unitId: hit.unitId,
        path: anchor.path,
        blobSha: anchor.blobSha,
      })),
    );
    if (anchors.length === 0) {
      return new Set();
    }
    const checked = await this.ports.anchors.check({
      repo: req.repo,
      baseCommit: req.baseCommit,
      anchors,
    });
    if (!checked.ok) {
      this.deps.logger.warn('blob anchor check failed; no freshness marks', {
        code: checked.error.code,
      });
      return new Set();
    }
    const changedIds = checked.value;
    return new Set(hits.filter((hit) => changedIds.has(hit.unitId)).map((hit) => unitRefOf(hit)));
  }

  private async changesSince(
    ctx: UseCaseContext,
    req: StepContextRequest,
    watermark: number,
  ): Promise<readonly ChangeRecord[]> {
    if (req.previousWatermark === undefined || req.previousWatermark >= watermark) {
      return [];
    }
    const fromWatermark = req.previousWatermark;
    const loaded = await this.deps.uow.read((tx) =>
      this.ports.index.changesBetween(tx, {
        workspaceId: ctx.workspaceId,
        fromWatermark,
        toWatermark: watermark,
      }),
    );
    if (!loaded.ok) {
      this.deps.logger.warn('change list unavailable; packing without it', {
        code: loaded.error.code,
      });
      return [];
    }
    return loaded.value;
  }

  private async openQuestions(
    ctx: UseCaseContext,
    req: StepContextRequest,
    questions: readonly { readonly concept: string }[],
  ): Promise<void> {
    for (const { concept } of questions) {
      const submitted = await this.ports.pipeline.submit(
        ctx,
        this.questionCandidate(ctx, req, concept),
      );
      if (!submitted.ok) {
        this.deps.logger.warn('coverage question was not submitted', {
          code: submitted.error.code,
          concept,
        });
      }
    }
  }

  private questionCandidate(
    ctx: UseCaseContext,
    req: StepContextRequest,
    concept: string,
  ): ProposalCandidate {
    const idempotencyKey = `${req.workItemId}:${concept}`;
    const originKey = `coverage:${idempotencyKey}`;
    const statement = `What does the knowledge base say about ${concept}?`;
    const payload: Record<string, unknown> = {
      origin: 'machine',
      schemaId: 'ambrosio.ku/question@1',
      body: {
        question: statement,
        whyItMatters: `A context pack for work item ${req.workItemId} could not cover this concept.`,
        owner: ctx.actor,
        status: 'open',
      },
      statement,
      humanStatement: null,
      machineStatement: statement,
      dok: null,
      classification: 'internal',
      halfLife: 'long',
      confidence: 'inferred',
      flavour: QUESTION_FLAVOUR,
      evidence: [],
    };
    return {
      origin: { key: originKey },
      proposal: {
        id: uuidFrom(idempotencyKey),
        workspaceId: ctx.workspaceId,
        kind: proposalKindForOp('ADD'),
        op: 'ADD',
        target: {
          unitId: null,
          unitKey: `coverage/${sha256Hex(idempotencyKey).slice(0, 16)}`,
        },
        baseRev: 0,
        payload,
        payloadHash: hashPayload(payload),
        authorityClass: 'run',
        validation: {
          schemaOk: false,
          citationSpansOk: false,
          classificationOk: false,
          scopeOk: false,
          flags: ['validation_pending'],
        },
        riskClass: 'C',
        adaptationLocus: 'external-state',
        version: 1,
        supersedesProposalId: null,
        flags: [],
        originKeys: [originKey],
      },
    };
  }
}
