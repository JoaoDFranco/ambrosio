// SPDX-License-Identifier: Apache-2.0
// Dream core: the handlers of the seven consolidation stages. Every handler returns proposal drafts
// and facts; none writes brain content. The orchestrator owns leases, checkpoints and submission.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  DREAM_MICRO_BATCH as DOMAIN_MICRO_BATCH,
  NEAR_DUP,
  NORMATIVE_FLAVOURS,
  UNIVERSAL_WORDS,
  assertTierChange,
  checkScopeBroadening,
  classifyUpdate,
  cloudWriteAllowed,
  findNearDuplicatePairs,
  normalizeStatement,
  summaryId,
  toMergeProposals,
  trigramSimilarity,
  verifySummary,
  type Candidate,
  type Classification,
  type NearDuplicatePair,
  type ScopeSet,
  type SummaryChild,
} from '@ambrosio/domain-knowledge';
import { appError, canonicalJson, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import {
  ClassificationSchema,
  ConfidenceSchema,
  EVIDENCE_STANCES,
  HALF_LIFE_CLASSES,
  KnowledgeUnitScope,
  validate,
  type AuthorityClass,
  type KnowledgeUnitScope as UnitScope,
  type ProposalKind,
  type ProposalOpV2,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

import type {
  BrainGraphLintRepository,
  CandidateDraft,
  ChapterView,
  ContestRecheckPort,
  ContestRecheckReader,
  DirtyEntry,
  DirtyReason,
  DreamDirtyStore,
  DreamModelCache,
  DreamModels,
  DreamRunRow,
  DreamSourceCursor,
  DreamStage,
  DreamUnitReader,
  DreamUnitView,
  EpisodeRef,
  GraphLintFinding,
  GraphLintKind,
  MorningTriage,
  MorningTriageSink,
  SummaryChildView,
  SummaryDraft,
} from './ports/dream-v2';
import { GRAPH_LINT_KINDS } from './ports/dream-v2';
import { runOrRollback } from './tx-abort';

const DIRTY_SET_TARGET = 'dream.dirty_set';
const CONTEST_RECHECK_TARGET = 'dream.contest_recheck';
const TRIAGE_TARGET = 'dream.morning_triage';

/** A cloud worker may write proposals only; every other write target is skipped for it. */
function sideWriteAllowed(run: DreamRunRow, target: string): boolean {
  return run.mode !== 'cloud_worker' || cloudWriteAllowed(target);
}

/** Share of episodes held out of consolidation each day; they are consolidated on the next run. */
export const HELD_OUT_SHARE = 0.1;
export const DREAM_MICRO_BATCH = DOMAIN_MICRO_BATCH;

/** Distinct episodes that must cite the same units before a recurrence or co-citation counts. */
export const CO_CITATION_MIN_EPISODES = 2;

/** Upper bound of held-out episodes the replay stage reads in one run. */
export const HELD_OUT_SCAN_LIMIT = 500;

export const DREAM_BLUEPRINT_VERSION = 'dream-v2';

const DREAM_ORIGIN_PREFIX = 'dream:';
const HELD_OUT_PERCENT = Math.round(HELD_OUT_SHARE * 100);
const NEUTRAL_AUTHORITY: AuthorityClass = 'run';

/** Deterministic daily selection: a source is held out when its day-salted hash falls in the share. */
export function isHeldOut(sourceId: string, runDay: string): boolean {
  return parseInt(sha256Hex(`${sourceId}:${runDay}`).slice(0, 8), 16) % 100 < HELD_OUT_PERCENT;
}

/** A proposal before the orchestrator gives it an id, a payload hash and a workspace. */
export type ProposalDraft = {
  readonly kind: ProposalKind;
  readonly op: ProposalOpV2;
  readonly target: { readonly unitId: string | null; readonly unitKey: string | null };
  readonly baseRev: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly originKeys: readonly string[];
  readonly riskClass: 'A' | 'B' | 'C' | 'D';
  readonly flags: readonly string[];
  readonly authorityClass: AuthorityClass;
};

export type StageOutput = {
  readonly proposals: readonly ProposalDraft[];
  readonly outputHash: string;
  readonly heldOut: readonly string[];
  readonly consolidated: readonly string[];
};

export type DreamCorePorts = {
  readonly units: DreamUnitReader;
  readonly lint: BrainGraphLintRepository;
  readonly dirty: DreamDirtyStore;
  readonly cursor: DreamSourceCursor;
  readonly cache: DreamModelCache;
  readonly models: DreamModels;
  readonly rechecks: ContestRecheckReader;
  readonly contestRecheck: ContestRecheckPort;
  readonly triage: MorningTriageSink;
  readonly modelProfile: string;
};

const CandidateDraftSchema = Type.Object({
  unitKey: Type.String({ minLength: 1 }),
  flavour: Type.String({ minLength: 1 }),
  schemaId: Type.String({ minLength: 1 }),
  assertion: Type.String({ minLength: 1 }),
  value: Type.Union([Type.String(), Type.Null()]),
  statement: Type.String({ minLength: 1 }),
  body: Type.Record(Type.String(), Type.Unknown()),
  scope: KnowledgeUnitScope,
  dok: Type.Union([
    Type.Literal(1),
    Type.Literal(2),
    Type.Literal(3),
    Type.Literal(4),
    Type.Null(),
  ]),
  classification: ClassificationSchema,
  halfLife: Type.Union(HALF_LIFE_CLASSES.map((value) => Type.Literal(value))),
  confidence: ConfidenceSchema,
  validFrom: Type.Union([Type.String(), Type.Null()]),
  validTo: Type.Union([Type.String(), Type.Null()]),
  evidence: Type.Array(
    Type.Object({
      locator: Type.Unknown(),
      quote: Type.Union([Type.String(), Type.Null()]),
      stance: Type.Union(EVIDENCE_STANCES.map((value) => Type.Literal(value))),
    }),
  ),
});
const CandidateListSchema = Type.Array(CandidateDraftSchema);

const SummaryDraftSchema = Type.Object({
  sentences: Type.Array(
    Type.Object({
      text: Type.String({ minLength: 1 }),
      citedUnitIds: Type.Array(Type.String({ minLength: 1 })),
    }),
  ),
});

type EpisodeCandidate = { readonly episode: EpisodeRef; readonly draft: CandidateDraft };

type ClassifiedCandidate =
  | { readonly kind: 'proposal'; readonly proposal: ProposalDraft }
  | { readonly kind: 'noop' }
  | { readonly kind: 'dropped' };

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function runDayOf(run: DreamRunRow): string {
  return run.startedAt.slice(0, 10);
}

function scopeKey(scope: UnitScope): string {
  const part = (items: readonly string[]): string => [...items].sort(compareText).join(',');
  return `${part(scope.domains)}|${part(scope.concepts)}|${part(scope.repos)}`;
}

function scopeSetOf(scope: UnitScope): ScopeSet {
  return {
    entities: [...scope.domains, ...scope.concepts],
    paths: [...scope.repos],
    environments: [],
    versions: [],
  };
}

function mergeScopes(left: UnitScope, right: UnitScope): UnitScope {
  const union = (a: readonly string[], b: readonly string[]): string[] => [
    ...new Set([...a, ...b]),
  ];
  return {
    domains: union(left.domains, right.domains),
    concepts: union(left.concepts, right.concepts),
    repos: union(left.repos, right.repos),
  };
}

function isProtected(unit: DreamUnitView): boolean {
  return unit.locked || unit.tier === 'T1';
}

function universalWordsIn(text: string): readonly string[] {
  const lower = text.toLowerCase();
  return UNIVERSAL_WORDS.filter((word) =>
    new RegExp(`(?<![a-z0-9])${word}(?![a-z0-9])`).test(lower),
  );
}

function sortedProposals(proposals: readonly ProposalDraft[]): readonly ProposalDraft[] {
  return proposals
    .map((proposal) => ({ proposal, text: canonicalJson(proposal) }))
    .sort((left, right) => compareText(left.text, right.text))
    .map((entry) => entry.proposal);
}

function lexicallyEquivalent(left: string, right: string): boolean {
  return (
    normalizeStatement(left) === normalizeStatement(right) ||
    trigramSimilarity(left, right) >= NEAR_DUP.trigram
  );
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const counts = {} as Record<K, number>;
  for (const key of keys) {
    counts[key] = 0;
  }
  return counts;
}

export class DreamCoreV2 {
  private readonly deps: AppDeps;
  private readonly ports: DreamCorePorts;

  constructor(deps: AppDeps, ports: DreamCorePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Stage 1: a digest of the visible unit revisions the run starts from. */
  async snapshot(ctx: UseCaseContext, run: DreamRunRow): Promise<Result<StageOutput>> {
    const units = await this.deps.uow.read((tx) =>
      this.ports.units.activeUnits(tx, ctx.workspaceId, run.scope),
    );
    if (!units.ok) {
      return units;
    }
    const revisions = units.value.map((unit) => `${unit.id}@${unit.rev}`).sort(compareText);
    this.deps.logger.info('dream_snapshot', { runId: run.id, units: revisions.length });
    return ok(this.output([], [], []));
  }

  /** Stage 2: contest re-checks, lint findings into the dirty set, repairs and lexical merges. */
  async lintAndCluster(ctx: UseCaseContext, run: DreamRunRow): Promise<Result<StageOutput>> {
    const rechecked = sideWriteAllowed(run, CONTEST_RECHECK_TARGET)
      ? await this.recheckContests(ctx)
      : ok(undefined);
    if (!rechecked.ok) {
      return rechecked;
    }
    const loaded = await this.deps.uow.read(async (tx) => {
      const findings = await this.ports.lint.lint(tx, ctx.workspaceId);
      if (!findings.ok) {
        return findings;
      }
      const units = await this.ports.units.activeUnits(tx, ctx.workspaceId, run.scope);
      if (!units.ok) {
        return units;
      }
      return ok({ findings: findings.value, units: units.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { findings, units } = loaded.value;
    const dirtied = sideWriteAllowed(run, DIRTY_SET_TARGET)
      ? await runOrRollback(this.deps.uow, (tx) =>
          this.ports.dirty.add(
            tx,
            ctx.workspaceId,
            findings.map((finding): DirtyEntry => ({ unitId: finding.unitId, reason: 'lint' })),
          ),
        )
      : ok(undefined);
    if (!dirtied.ok) {
      return dirtied;
    }
    const byId = new Map(units.map((unit) => [unit.id, unit]));
    const proposals: ProposalDraft[] = [];
    for (const finding of findings) {
      const unit = byId.get(finding.unitId);
      if (unit === undefined) {
        continue;
      }
      if (isProtected(unit)) {
        this.deps.logger.warn('dream_protected_unit_draft_dropped', {
          unitId: unit.id,
          reason: finding.kind,
        });
        continue;
      }
      proposals.push(this.repairDraft(unit, finding));
    }
    proposals.push(...this.lexicalMerges(units));
    return ok(this.output(proposals, [], []));
  }

  /** Stage 3: units cited by several independent episodes of the batch go to the dirty set. */
  async recurrence(
    ctx: UseCaseContext,
    run: DreamRunRow,
    batch: readonly EpisodeRef[],
  ): Promise<Result<StageOutput>> {
    const { active, heldOut } = this.split(run, batch);
    const citedBy = new Map<string, Set<string>>();
    for (const episode of active) {
      for (const unitId of episode.citedUnitIds) {
        const sources = citedBy.get(unitId) ?? new Set<string>();
        sources.add(episode.sourceId);
        citedBy.set(unitId, sources);
      }
    }
    const entries: DirtyEntry[] = [...citedBy.entries()]
      .filter(([, sources]) => sources.size >= CO_CITATION_MIN_EPISODES)
      .map(([unitId]): DirtyEntry => ({ unitId, reason: 'recurrence' }))
      .sort((left, right) => compareText(left.unitId, right.unitId));
    if (entries.length > 0 && sideWriteAllowed(run, DIRTY_SET_TARGET)) {
      const added = await runOrRollback(this.deps.uow, (tx) =>
        this.ports.dirty.add(tx, ctx.workspaceId, entries),
      );
      if (!added.ok) {
        return added;
      }
    }
    return ok(this.output([], heldOut, []));
  }

  /** Stage 4: candidate extraction per episode and removal of duplicates inside the batch. */
  async extractAndMerge(
    ctx: UseCaseContext,
    run: DreamRunRow,
    batch: readonly EpisodeRef[],
  ): Promise<Result<StageOutput>> {
    const { heldOut } = this.split(run, batch);
    const candidates = await this.candidatesFor(ctx, run, batch, 4);
    if (!candidates.ok) {
      return candidates;
    }
    return ok(this.output([], heldOut, []));
  }

  /** Stage 5: classification against neighbours; every non-held-out episode is consolidated. */
  async classifyAndContradict(
    ctx: UseCaseContext,
    run: DreamRunRow,
    batch: readonly EpisodeRef[],
  ): Promise<Result<StageOutput>> {
    const { active, heldOut } = this.split(run, batch);
    const candidates = await this.candidatesFor(ctx, run, batch, 4);
    if (!candidates.ok) {
      return candidates;
    }
    const proposals: ProposalDraft[] = [];
    for (const candidate of candidates.value) {
      const classified = await this.classifyCandidate(ctx, candidate);
      if (!classified.ok) {
        return classified;
      }
      if (classified.value.kind === 'proposal') {
        proposals.push(classified.value.proposal);
      }
    }
    return ok(
      this.output(
        proposals,
        heldOut,
        active.map((episode) => episode.sourceId),
      ),
    );
  }

  /** Stage 6: held-out replay, co-citation merges and verified DOK2 summaries. */
  async replayAndVerifySummaries(
    ctx: UseCaseContext,
    run: DreamRunRow,
  ): Promise<Result<StageOutput>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const episodes = await this.ports.cursor.unconsolidated(tx, {
        workspaceId: ctx.workspaceId,
        afterSourceId: null,
        limit: HELD_OUT_SCAN_LIMIT,
      });
      if (!episodes.ok) {
        return episodes;
      }
      const units = await this.ports.units.activeUnits(tx, ctx.workspaceId, run.scope);
      if (!units.ok) {
        return units;
      }
      const chapters = await this.ports.units.chapters(tx, ctx.workspaceId, run.scope);
      if (!chapters.ok) {
        return chapters;
      }
      return ok({ episodes: episodes.value, units: units.value, chapters: chapters.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const day = runDayOf(run);
    const heldOutEpisodes = loaded.value.episodes.filter((episode) =>
      isHeldOut(episode.sourceId, day),
    );
    const explanatory = await this.explanatoryShares(ctx, heldOutEpisodes);
    if (!explanatory.ok) {
      return explanatory;
    }
    this.deps.logger.info('dream_replay', {
      runId: run.id,
      heldOut: heldOutEpisodes.length,
      explanatoryShareByScope: explanatory.value,
    });
    const proposals: ProposalDraft[] = [
      ...this.coCitationMerges(heldOutEpisodes, loaded.value.units),
    ];
    for (const chapter of loaded.value.chapters) {
      const summary = await this.summaryProposal(ctx, chapter);
      if (!summary.ok) {
        return summary;
      }
      if (summary.value !== null) {
        proposals.push(summary.value);
      }
    }
    return ok(
      this.output(
        proposals,
        heldOutEpisodes.map((episode) => episode.sourceId),
        [],
      ),
    );
  }

  /** Stage 7: counts and unit links only; no model call and nothing about people. */
  async morningTriage(ctx: UseCaseContext, run: DreamRunRow): Promise<Result<StageOutput>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const dirty = await this.ports.dirty.list(tx, ctx.workspaceId);
      if (!dirty.ok) {
        return dirty;
      }
      const findings = await this.ports.lint.lint(tx, ctx.workspaceId);
      if (!findings.ok) {
        return findings;
      }
      const waiting = await this.ports.cursor.unconsolidated(tx, {
        workspaceId: ctx.workspaceId,
        afterSourceId: null,
        limit: HELD_OUT_SCAN_LIMIT,
      });
      if (!waiting.ok) {
        return waiting;
      }
      return ok({ dirty: dirty.value, findings: findings.value, waiting: waiting.value.length });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const dirtyByReason = zeroCounts<DirtyReason>(['lint', 'contest_recheck', 'recurrence']);
    for (const entry of loaded.value.dirty) {
      dirtyByReason[entry.reason] += 1;
    }
    const lintByKind = zeroCounts<GraphLintKind>(GRAPH_LINT_KINDS);
    for (const finding of loaded.value.findings) {
      lintByKind[finding.kind] += 1;
    }
    const unitLinks = [
      ...new Set([
        ...loaded.value.dirty.map((entry) => entry.unitId),
        ...loaded.value.findings.map((finding) => finding.unitId),
      ]),
    ]
      .sort(compareText)
      .map((unitId) => `unit:${unitId}`);
    const triage: MorningTriage = {
      runId: run.id,
      dirtyByReason,
      lintByKind,
      unconsolidated: loaded.value.waiting,
      unitLinks,
    };
    if (sideWriteAllowed(run, TRIAGE_TARGET)) {
      const written = await runOrRollback(this.deps.uow, (tx) =>
        this.ports.triage.write(tx, ctx.workspaceId, triage),
      );
      if (!written.ok) {
        return written;
      }
    }
    return ok(this.output([], [], []));
  }

  private output(
    proposals: readonly ProposalDraft[],
    heldOut: readonly string[],
    consolidated: readonly string[],
  ): StageOutput {
    const sorted = sortedProposals(proposals);
    return {
      proposals: sorted,
      outputHash: sha256Hex(canonicalJson(sorted)),
      heldOut,
      consolidated,
    };
  }

  private split(
    run: DreamRunRow,
    batch: readonly EpisodeRef[],
  ): { active: readonly EpisodeRef[]; heldOut: readonly string[] } {
    const day = runDayOf(run);
    const active: EpisodeRef[] = [];
    const heldOut: string[] = [];
    for (const episode of batch) {
      if (isHeldOut(episode.sourceId, day)) {
        heldOut.push(episode.sourceId);
      } else {
        active.push(episode);
      }
    }
    return { active, heldOut };
  }

  private async recheckContests(ctx: UseCaseContext): Promise<Result<void>> {
    const dirty = await this.deps.uow.read((tx) => this.ports.dirty.list(tx, ctx.workspaceId));
    if (!dirty.ok) {
      return dirty;
    }
    const unitIds = [
      ...new Set(
        dirty.value.filter((entry) => entry.reason === 'contest_recheck').map((e) => e.unitId),
      ),
    ].sort(compareText);
    if (unitIds.length === 0) {
      return ok(undefined);
    }
    const pending = await this.deps.uow.read((tx) => this.ports.rechecks.pendingFor(tx, unitIds));
    if (!pending.ok) {
      return pending;
    }
    for (const unitId of unitIds) {
      let allRecorded = true;
      for (const contest of pending.value.filter((row) => row.incumbentUnitId === unitId)) {
        const holds = await this.deps.uow.read((tx) =>
          this.ports.rechecks.incumbentHolds(tx, unitId),
        );
        if (!holds.ok) {
          return holds;
        }
        const recorded = await this.ports.contestRecheck.recordRecheck(ctx, {
          contestId: contest.contestId,
          incumbentHolds: holds.value,
        });
        if (!recorded.ok) {
          allRecorded = false;
          this.deps.logger.warn('dream_contest_recheck_failed', {
            contestId: contest.contestId,
            code: recorded.error.code,
          });
        }
      }
      if (allRecorded) {
        const removed = await runOrRollback(this.deps.uow, (tx) =>
          this.ports.dirty.remove(tx, ctx.workspaceId, { unitId, reason: 'contest_recheck' }),
        );
        if (!removed.ok) {
          return removed;
        }
      }
    }
    return ok(undefined);
  }

  private unitPayload(
    unit: DreamUnitView,
    extras: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return {
      origin: 'machine',
      schemaId: unit.schemaId,
      body: unit.body,
      statement: unit.statement,
      humanStatement: null,
      machineStatement: unit.statement,
      dok: unit.dok,
      classification: unit.classification,
      halfLife: unit.halfLife,
      confidence: unit.confidence,
      scope: unit.scope,
      flavour: unit.flavour,
      blueprintVersion: DREAM_BLUEPRINT_VERSION,
      model: this.ports.modelProfile,
      ...extras,
    };
  }

  private repairDraft(unit: DreamUnitView, finding: GraphLintFinding): ProposalDraft {
    const flags = [`lint:${finding.kind}`];
    if (finding.kind === 'evidence_only_synthetic') {
      flags.push('synthetic_only_evidence');
    }
    return {
      kind: 'ku_update',
      op: 'UPDATE',
      target: { unitId: unit.id, unitKey: unit.key },
      baseRev: unit.rev,
      payload: this.unitPayload(unit, {
        rationale: `graph lint ${finding.kind}: ${finding.detail}`,
      }),
      originKeys: [`${DREAM_ORIGIN_PREFIX}lint:${finding.kind}:${unit.id}`],
      riskClass: 'C',
      flags,
      authorityClass: NEUTRAL_AUTHORITY,
    };
  }

  private mergeDraft(
    keep: DreamUnitView,
    away: DreamUnitView,
    rationale: string,
    originKey: string,
  ): ProposalDraft {
    const keptWords = universalWordsIn(keep.statement);
    const awayWords = new Set(universalWordsIn(away.statement));
    const guard = checkScopeBroadening({
      proposalScopes: scopeSetOf(mergeScopes(keep.scope, away.scope)),
      evidenceScopes: [scopeSetOf(keep.scope), scopeSetOf(away.scope)],
      text: keep.statement,
      evidenceCoversAll: keptWords.every((word) => awayWords.has(word)),
      classification: keep.classification,
      evidenceClassifications: [
        keep.classification,
        away.classification,
      ] as readonly Classification[],
    });
    return {
      kind: 'ku_merge',
      op: 'MERGE',
      target: { unitId: keep.id, unitKey: keep.key },
      baseRev: keep.rev,
      payload: this.unitPayload(keep, { mergeAwayKeys: [away.key], rationale }),
      originKeys: [originKey],
      riskClass: 'C',
      flags: guard.flags,
      authorityClass: NEUTRAL_AUTHORITY,
    };
  }

  private lexicalMerges(units: readonly DreamUnitView[]): readonly ProposalDraft[] {
    const eligible = units.filter((unit) => !isProtected(unit));
    const byId = new Map(eligible.map((unit) => [unit.id, unit]));
    const pairs: readonly NearDuplicatePair[] = findNearDuplicatePairs(
      eligible.map((unit) => ({
        id: unit.id,
        flavour: unit.flavour,
        scope: scopeKey(unit.scope),
        text: unit.statement,
      })),
      { semantic: false },
    );
    const drafts: ProposalDraft[] = [];
    for (const merge of toMergeProposals(pairs)) {
      const keep = byId.get(merge.keepId);
      const away = byId.get(merge.mergeId);
      if (keep === undefined || away === undefined) {
        continue;
      }
      drafts.push(
        this.mergeDraft(
          keep,
          away,
          `near duplicate by ${merge.signal} similarity ${merge.score.toFixed(2)}`,
          `${DREAM_ORIGIN_PREFIX}merge:${keep.id}:${away.id}`,
        ),
      );
    }
    return drafts;
  }

  private coCitationMerges(
    heldOut: readonly EpisodeRef[],
    units: readonly DreamUnitView[],
  ): readonly ProposalDraft[] {
    const byId = new Map(units.map((unit) => [unit.id, unit]));
    const pairSources = new Map<string, Set<string>>();
    for (const episode of heldOut) {
      const cited = [...new Set(episode.citedUnitIds)].sort(compareText);
      for (let i = 0; i < cited.length; i += 1) {
        for (let j = i + 1; j < cited.length; j += 1) {
          const key = `${cited[i]}\u0000${cited[j]}`;
          const sources = pairSources.get(key) ?? new Set<string>();
          sources.add(episode.sourceId);
          pairSources.set(key, sources);
        }
      }
    }
    const drafts: ProposalDraft[] = [];
    for (const [key, sources] of [...pairSources.entries()].sort(([a], [b]) => compareText(a, b))) {
      if (sources.size < CO_CITATION_MIN_EPISODES) {
        continue;
      }
      const [keepId, awayId] = key.split('\u0000');
      const keep = keepId === undefined ? undefined : byId.get(keepId);
      const away = awayId === undefined ? undefined : byId.get(awayId);
      if (keep === undefined || away === undefined || isProtected(keep) || isProtected(away)) {
        continue;
      }
      drafts.push(
        this.mergeDraft(
          keep,
          away,
          `co-cited by ${sources.size} held-out episodes`,
          `${DREAM_ORIGIN_PREFIX}cocite:${keep.id}:${away.id}`,
        ),
      );
    }
    return drafts;
  }

  private async cached<T>(
    stage: DreamStage,
    request: unknown,
    parse: (value: unknown) => Result<T>,
    produce: () => Promise<Result<unknown>>,
  ): Promise<Result<T>> {
    const key = {
      stage,
      inputSha256: sha256Hex(canonicalJson(request)),
      modelProfile: this.ports.modelProfile,
    };
    const hit = await this.ports.cache.get(key);
    if (!hit.ok) {
      return hit;
    }
    if (hit.value !== null) {
      const parsedHit = parse(hit.value);
      if (parsedHit.ok) {
        return parsedHit;
      }
    }
    const made = await produce();
    if (!made.ok) {
      return made;
    }
    const parsed = parse(made.value);
    if (!parsed.ok) {
      return err(appError('validation_failed', 'model output does not match its schema'));
    }
    const stored = await this.ports.cache.put(key, parsed.value);
    if (!stored.ok) {
      return stored;
    }
    return parsed;
  }

  private async extract(
    ctx: UseCaseContext,
    stage: DreamStage,
    episode: EpisodeRef,
  ): Promise<Result<readonly CandidateDraft[]>> {
    const request = {
      workspaceId: ctx.workspaceId,
      episode,
      modelProfile: this.ports.modelProfile,
    };
    return this.cached<readonly CandidateDraft[]>(
      stage,
      request,
      (value) => validate(CandidateListSchema, value),
      () => this.ports.models.extractCandidates(request),
    );
  }

  private async candidatesFor(
    ctx: UseCaseContext,
    run: DreamRunRow,
    batch: readonly EpisodeRef[],
    stage: DreamStage,
  ): Promise<Result<readonly EpisodeCandidate[]>> {
    const { active } = this.split(run, batch);
    const seen = new Set<string>();
    const unique: EpisodeCandidate[] = [];
    for (const episode of active) {
      const drafts = await this.extract(ctx, stage, episode);
      if (!drafts.ok) {
        return drafts;
      }
      for (const draft of drafts.value) {
        const key = [
          draft.flavour,
          scopeKey(draft.scope),
          normalizeStatement(draft.assertion),
          draft.value ?? '',
        ].join('\u0000');
        if (!seen.has(key)) {
          seen.add(key);
          unique.push({ episode, draft });
        }
      }
    }
    const indexed = unique.map((entry, index) => ({
      entry,
      id: String(index).padStart(8, '0'),
    }));
    const duplicates = new Set(
      findNearDuplicatePairs(
        indexed.map(({ entry, id }) => ({
          id,
          flavour: entry.draft.flavour,
          scope: scopeKey(entry.draft.scope),
          text: entry.draft.assertion,
        })),
        { semantic: false },
      ).map((pair) => pair.b),
    );
    return ok(indexed.filter(({ id }) => !duplicates.has(id)).map(({ entry }) => entry));
  }

  private candidateOf(entry: EpisodeCandidate): Candidate {
    return {
      assertion: entry.draft.assertion,
      value: entry.draft.value,
      originKey: `${DREAM_ORIGIN_PREFIX}${entry.episode.sourceId}`,
      scope: scopeKey(entry.draft.scope),
      validFrom: entry.draft.validFrom,
      validTo: entry.draft.validTo,
      ordering: null,
      sameAuthorEdit: false,
    };
  }

  private candidatePayload(entry: EpisodeCandidate): Record<string, unknown> {
    const { draft, episode } = entry;
    return {
      origin: 'machine',
      schemaId: draft.schemaId,
      body: draft.body,
      statement: draft.statement,
      humanStatement: null,
      machineStatement: draft.statement,
      dok: draft.dok,
      classification: draft.classification,
      halfLife: draft.halfLife,
      confidence: draft.confidence,
      scope: draft.scope,
      flavour: draft.flavour,
      validFrom: draft.validFrom,
      validTo: draft.validTo,
      evidence: draft.evidence.map((item) => ({
        sourceId: episode.sourceId,
        locator: item.locator,
        quote: item.quote,
        stance: item.stance,
      })),
      blueprintVersion: DREAM_BLUEPRINT_VERSION,
      model: this.ports.modelProfile,
    };
  }

  private async classifyCandidate(
    ctx: UseCaseContext,
    entry: EpisodeCandidate,
  ): Promise<Result<ClassifiedCandidate>> {
    const context = await this.deps.uow.read((tx: Tx) =>
      this.ports.units.neighbours(tx, ctx.workspaceId, entry.draft),
    );
    if (!context.ok) {
      return context;
    }
    const verdict = classifyUpdate(
      this.candidateOf(entry),
      context.value.neighbours,
      lexicallyEquivalent,
    );
    if (verdict.cls === 'NOOP' || verdict.cls === 'DUPLICATE') {
      return ok({ kind: 'noop' });
    }
    const originKeys = [`${DREAM_ORIGIN_PREFIX}${entry.episode.sourceId}`];
    const payload = this.candidatePayload(entry);
    if (verdict.cls === 'ADD') {
      return ok({
        kind: 'proposal',
        proposal: {
          kind: 'ku_create',
          op: 'ADD',
          target: { unitId: null, unitKey: entry.draft.unitKey },
          baseRev: 0,
          payload,
          originKeys,
          riskClass: verdict.riskClass,
          flags: [],
          authorityClass: NEUTRAL_AUTHORITY,
        },
      });
    }
    const neighbour = context.value.neighbours.find((n) => n.unitId === verdict.targetUnitId);
    const key =
      verdict.targetUnitId === null ? undefined : context.value.neighbourKeys[verdict.targetUnitId];
    if (neighbour === undefined || key === undefined) {
      this.deps.logger.warn('dream_classification_without_neighbour', { cls: verdict.cls });
      return ok({ kind: 'dropped' });
    }
    if (neighbour.lockedT1) {
      // Only normative flavours can be locked, and a neighbour view carries no flavour.
      const change = assertTierChange({
        flavour: NORMATIVE_FLAVOURS[0],
        from: { locked: true, tier: 'T1' },
        to: { locked: true, tier: 'T1' },
        actor: 'machine',
        statementChanged: verdict.cls !== 'CONTEST',
        change: verdict.cls === 'CONTEST' ? 'question' : 'edit',
      });
      if (!change.ok) {
        this.deps.logger.warn('dream_protected_unit_draft_dropped', {
          unitId: neighbour.unitId,
          reason: verdict.cls,
        });
        return ok({ kind: 'dropped' });
      }
    }
    return ok({
      kind: 'proposal',
      proposal: {
        kind: 'ku_update',
        op: verdict.cls,
        target: { unitId: neighbour.unitId, unitKey: key },
        baseRev: neighbour.rev,
        payload,
        originKeys,
        riskClass: verdict.riskClass,
        flags: [],
        authorityClass: NEUTRAL_AUTHORITY,
      },
    });
  }

  private async explanatoryShares(
    ctx: UseCaseContext,
    heldOut: readonly EpisodeRef[],
  ): Promise<Result<Readonly<Record<string, number>>>> {
    const totals = new Map<string, { noop: number; all: number }>();
    for (const episode of heldOut) {
      const drafts = await this.extract(ctx, 6, episode);
      if (!drafts.ok) {
        return drafts;
      }
      let explained = true;
      for (const draft of drafts.value) {
        const classified = await this.classifyCandidate(ctx, { episode, draft });
        if (!classified.ok) {
          return classified;
        }
        if (classified.value.kind !== 'noop') {
          explained = false;
        }
      }
      const total = totals.get(episode.scope) ?? { noop: 0, all: 0 };
      totals.set(episode.scope, {
        noop: total.noop + (explained ? 1 : 0),
        all: total.all + 1,
      });
    }
    const shares: Record<string, number> = {};
    for (const [scope, total] of totals) {
      shares[scope] = total.noop / total.all;
    }
    return ok(shares);
  }

  private async summaryProposal(
    ctx: UseCaseContext,
    chapter: ChapterView,
  ): Promise<Result<ProposalDraft | null>> {
    if (chapter.children.length === 0) {
      return ok(null);
    }
    const id = summaryId(
      chapter.scope,
      chapter.children.map((child) => child.revisionId),
    );
    if (chapter.existingSummaryIds.includes(id)) {
      return ok(null);
    }
    const request = {
      workspaceId: ctx.workspaceId,
      scope: chapter.scope,
      children: chapter.children,
      modelProfile: this.ports.modelProfile,
    };
    const drafted = await this.cached<SummaryDraft>(
      6,
      request,
      (value) => validate(SummaryDraftSchema, value),
      () => this.ports.models.draftSummary(request),
    );
    if (!drafted.ok) {
      return drafted;
    }
    const lookup: Record<string, SummaryChild> = {};
    for (const child of chapter.children) {
      lookup[child.unitId] = { text: child.text, key: child.key };
    }
    const verified = verifySummary(drafted.value, lookup);
    if (!verified.ok) {
      this.deps.logger.warn('dream_summary_blocked', {
        scope: chapter.scope,
        reason: verified.error.message,
      });
      return ok(null);
    }
    return ok(this.summaryDraft(chapter, id, drafted.value, chapter.children));
  }

  private summaryDraft(
    chapter: ChapterView,
    id: string,
    summary: SummaryDraft,
    children: readonly SummaryChildView[],
  ): ProposalDraft {
    const statement = summary.sentences.map((sentence) => sentence.text).join(' ');
    return {
      kind: 'ku_create',
      op: 'ADD',
      target: { unitId: null, unitKey: `${chapter.scope}/summary-${id.slice(0, 16)}` },
      baseRev: 0,
      payload: {
        origin: 'machine',
        schemaId: chapter.schemaId,
        body: {
          summaryId: id,
          sentences: summary.sentences,
          childUnitIds: children.map((child) => child.unitId),
        },
        statement,
        humanStatement: null,
        machineStatement: statement,
        dok: 2,
        classification: chapter.classification,
        halfLife: 'medium',
        confidence: 'supported',
        scope: chapter.unitScope,
        flavour: chapter.flavour,
        blueprintVersion: DREAM_BLUEPRINT_VERSION,
        model: this.ports.modelProfile,
      },
      originKeys: [`${DREAM_ORIGIN_PREFIX}summary:${id}`],
      riskClass: 'C',
      flags: [],
      authorityClass: NEUTRAL_AUTHORITY,
    };
  }
}
