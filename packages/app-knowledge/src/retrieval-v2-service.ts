// SPDX-License-Identifier: Apache-2.0
// Retrieval on the v2 pipeline: hard filters, structural, lexical and semantic candidates, rank
// fusion, damped graph hops, an optional rerank blend, a policy filter and a bounded cache.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  blendRerank,
  buildHardFilters,
  expandGraph,
  fuseV2,
  passesHardFilters,
  retrievalCacheKey,
  shapeQuery,
  type CandidateList,
  type Classification,
  type ExpandedNode,
  type FilterableUnit,
  type FusedCandidate,
  type GraphEdge,
  type HardFilterSpec,
  type ScoreTrace,
  type ShapedQuery,
} from '@ambrosio/domain-knowledge';
import { isAtMost, parseClassificationOrRestricted } from '@ambrosio/domain-platform';
import {
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type DomainEvent,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type {
  CachedHit,
  CachedRetrieval,
  IndexCandidate,
  IndexUnit,
  RetrievalPorts,
  ShapedRetrievalQuery,
  UnitPolicyState,
} from './ports/retrieval';

/** Seeds taken from the fused list into the graph expansion. */
export const GRAPH_SEED_COUNT = 10;
/** Items sent to the reranker; lower-ranked fused candidates keep their fused order. */
export const RERANK_WINDOW = 50;
/** The classification ceiling used when a query names none. */
export const DEFAULT_CLASSIFICATION_CEILING: Classification = 'internal';

const MIN_CHANNEL_LIMIT = 50;
const PPR_ITERATIONS = 20;
const MAX_GRAPH_HOPS = 2;

export type RetrievalQuery = {
  readonly text: string;
  readonly touchedPaths?: readonly string[];
  readonly symbols?: readonly string[];
  readonly scopes: readonly string[];
  readonly asOf?: Iso8601;
  readonly watermark?: number;
  readonly limit?: number;
  /** Highest classification the caller may read; restricted content is never served whatever this says. */
  readonly classificationCeiling?: Classification;
};

export type RetrievalHit = {
  readonly unitKey: string;
  readonly rev: number;
  readonly unitId: string;
  readonly status: string;
  readonly confidence: string;
  readonly machineOnly: boolean;
  readonly disputed: boolean;
  readonly stale: boolean;
  readonly contradictsLabel: boolean;
  readonly scoreTrace: ScoreTrace;
  readonly workspaceId: string;
  readonly classification: Classification;
  readonly statement: string;
  readonly concepts: readonly string[];
  readonly successor: { readonly key: string; readonly revision: number } | null;
  readonly originBrain: string | null;
  readonly anchors: readonly { readonly path: string; readonly blobSha: string }[];
};

export type DegradedChannel = 'semantic' | 'rerank';

export type RetrievalResult = {
  readonly hits: readonly RetrievalHit[];
  readonly watermark: number;
  readonly cacheHit: boolean;
  readonly degradedChannels: readonly DegradedChannel[];
  /** The shaped query the hits answer, so a pack can report its sub-queries and concepts. */
  readonly shaped: ShapedQuery;
};

/** Which parts of the pipeline run; production arms follow the toggles, ablation arms are explicit. */
export type RetrievalArms = {
  readonly structural: boolean;
  readonly semantic: boolean;
  readonly graphHops: 0 | 1 | 2;
  readonly rerank: boolean;
  /** Personalised PageRank in place of the damped hops; only the ablation runner sets it. */
  readonly ppr: { readonly damping: number } | null;
};

type UnitIndex = Map<string, IndexUnit>;

type ReadOutcome = { readonly result: RetrievalResult; readonly entry: CachedRetrieval | null };

const BASE_FILTERS_PASSED: readonly string[] = [
  'workspace',
  'classification',
  'accepted',
  'watermark',
  'as_of',
];

function graphHopsFrom(value: number): 0 | 1 | 2 {
  const capped = Math.min(MAX_GRAPH_HOPS, Math.max(0, Math.trunc(value)));
  return capped === 0 ? 0 : capped === 1 ? 1 : 2;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function unavailable(channel: string, cause: AppError): AppError {
  return appError('unavailable', `${channel} retrieval is unavailable`, { channel }, cause);
}

function statusRank(status: string): number {
  return status === 'accepted' ? 0 : 1;
}

function stringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items = value.filter((entry): entry is string => typeof entry === 'string');
  return items.length === value.length ? items : null;
}

function payloadRecord(payload: unknown): Readonly<Record<string, unknown>> {
  return typeof payload === 'object' && payload !== null
    ? (payload as Readonly<Record<string, unknown>>)
    : {};
}

/** Workspace-qualified scope key used by the cache. */
export function cacheScopeKey(workspaceId: string, scope: string): string {
  return `${workspaceId}:${scope}`;
}

/**
 * Personalised PageRank over the loaded relations: restart mass sits on the seeds and each step
 * continues along an edge with probability `damping`.
 */
function personalisedPageRank(input: {
  readonly seeds: readonly { readonly id: string; readonly score: number }[];
  readonly edges: (id: string) => readonly GraphEdge[];
  readonly eligible: (id: string) => boolean;
  readonly damping: number;
  readonly maxHops: number;
}): readonly ExpandedNode[] {
  const seeds = input.seeds.filter((seed) => input.eligible(seed.id));
  const total = seeds.reduce((sum, seed) => sum + seed.score, 0);
  if (seeds.length === 0 || total <= 0) {
    return [];
  }
  const seedIds = new Set(seeds.map((seed) => seed.id));
  const parent = new Map<string, { readonly from: string; readonly kind: GraphEdge['kind'] }>();
  const adjacency = new Map<string, readonly string[]>();
  let frontier = seeds.map((seed) => seed.id).sort(compareIds);
  const seen = new Set(frontier);
  for (let hop = 0; hop < input.maxHops; hop += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      const targets = input
        .edges(id)
        .filter((edge) => input.eligible(edge.to))
        .sort((a, b) => compareIds(a.to, b.to));
      adjacency.set(id, [...new Set(targets.map((edge) => edge.to))]);
      for (const edge of targets) {
        if (!seen.has(edge.to)) {
          seen.add(edge.to);
          parent.set(edge.to, { from: id, kind: edge.kind });
          next.push(edge.to);
        }
      }
    }
    frontier = next.sort(compareIds);
  }
  const restart = new Map(seeds.map((seed) => [seed.id, seed.score / total]));
  let rank = new Map(restart);
  for (let step = 0; step < PPR_ITERATIONS; step += 1) {
    const next = new Map<string, number>();
    for (const [id, mass] of restart) {
      next.set(id, (1 - input.damping) * mass);
    }
    for (const [id, mass] of rank) {
      const targets = adjacency.get(id) ?? [];
      if (targets.length === 0) {
        continue;
      }
      const share = (input.damping * mass) / targets.length;
      for (const target of targets) {
        next.set(target, (next.get(target) ?? 0) + share);
      }
    }
    rank = next;
  }
  const nodes: ExpandedNode[] = [];
  for (const [id, score] of rank) {
    if (seedIds.has(id)) {
      continue;
    }
    const path: string[] = [id];
    let cursor = parent.get(id);
    const viaContradicts = cursor?.kind === 'contradicts';
    while (cursor !== undefined) {
      path.unshift(cursor.from);
      cursor = parent.get(cursor.from);
    }
    nodes.push({ id, score, hopPath: path, viaContradicts });
  }
  return nodes.sort((a, b) => b.score - a.score || compareIds(a.id, b.id));
}

export class RetrievalService {
  private readonly deps: AppDeps;
  private readonly ports: RetrievalPorts;

  constructor(deps: AppDeps, ports: RetrievalPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** The arms the toggles and settings select for production retrieval. */
  productionArms(): RetrievalArms {
    const local = this.deps.toggles.isOn('models.local');
    return {
      structural: true,
      semantic: this.deps.toggles.isOn('retrieval.semantic'),
      graphHops: graphHopsFrom(this.deps.settings.get('retrieval.graphHops')),
      rerank: this.deps.toggles.isOn('retrieval.rerank') && local,
      ppr: null,
    };
  }

  async retrieve(ctx: UseCaseContext, query: RetrievalQuery): Promise<Result<RetrievalResult>> {
    return this.execute(ctx, query, this.productionArms(), true);
  }

  /** Runs the pipeline with explicit arms and never reads or writes the cache. */
  async retrieveWithArms(
    ctx: UseCaseContext,
    query: RetrievalQuery,
    arms: RetrievalArms,
  ): Promise<Result<RetrievalResult>> {
    if (arms.ppr !== null && !this.deps.toggles.isOn('retrieval.ppr')) {
      return err(appError('toggle_off', 'personalised PageRank retrieval is off'));
    }
    return this.execute(ctx, query, arms, false);
  }

  async onUnitRevised(event: DomainEvent<'ku.revised'>): Promise<void> {
    const payload = payloadRecord(event.payload);
    await this.invalidate(this.scopesOf(payload));
  }

  async onChangesetPublished(event: DomainEvent<'changeset.published'>): Promise<void> {
    const payload = payloadRecord(event.payload);
    await this.invalidate(this.scopesOf(payload));
  }

  private scopesOf(payload: Readonly<Record<string, unknown>>): readonly string[] {
    const workspaceId = payload['workspaceId'];
    const scopes = stringList(payload['scopes']);
    if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
      return ['*'];
    }
    if (scopes === null || scopes.length === 0) {
      return [cacheScopeKey(workspaceId, '*')];
    }
    return scopes.map((scope) => cacheScopeKey(workspaceId, scope));
  }

  private async invalidate(scopes: readonly string[]): Promise<void> {
    try {
      const outcome = await this.deps.uow.run((tx) =>
        this.ports.cache.invalidateScopes(tx, scopes),
      );
      if (!outcome.ok) {
        this.deps.logger.warn('retrieval cache invalidation failed', {
          code: outcome.error.code,
          scopes,
        });
      }
    } catch (error) {
      this.deps.logger.error('retrieval cache invalidation threw', {
        message: error instanceof Error ? error.message : String(error),
        scopes,
      });
    }
  }

  private async writeCache(entry: CachedRetrieval): Promise<void> {
    try {
      const outcome = await this.deps.uow.run((tx) => this.ports.cache.put(tx, entry));
      if (!outcome.ok) {
        this.deps.logger.warn('retrieval cache write failed', { code: outcome.error.code });
      }
    } catch (error) {
      this.deps.logger.warn('retrieval cache write threw', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async execute(
    ctx: UseCaseContext,
    query: RetrievalQuery,
    arms: RetrievalArms,
    useCache: boolean,
  ): Promise<Result<RetrievalResult>> {
    const outcome = await this.deps.uow.read((tx) => this.read(tx, ctx, query, arms, useCache));
    if (!outcome.ok) {
      return outcome;
    }
    if (outcome.value.entry !== null) {
      await this.writeCache(outcome.value.entry);
    }
    return ok(outcome.value.result);
  }

  private async resolveLinks(
    tx: Tx,
    ctx: UseCaseContext,
    workspaceIds: Iterable<string>,
  ): Promise<ReadonlyMap<string, boolean>> {
    const allowed = new Map<string, boolean>();
    for (const workspaceId of [...new Set(workspaceIds)].sort(compareIds)) {
      if (workspaceId === ctx.workspaceId) {
        continue;
      }
      const link = await this.ports.links.isAllowed(tx, ctx.workspaceId, workspaceId);
      if (!link.ok) {
        this.deps.logger.warn('workspace link check failed; treating as not linked', {
          code: link.error.code,
        });
      }
      allowed.set(workspaceId, link.ok && link.value);
    }
    return allowed;
  }

  private async read(
    tx: Tx,
    ctx: UseCaseContext,
    query: RetrievalQuery,
    arms: RetrievalArms,
    useCache: boolean,
  ): Promise<Result<ReadOutcome>> {
    const requested = query.classificationCeiling ?? DEFAULT_CLASSIFICATION_CEILING;
    const ceiling: Classification = requested === 'restricted' ? 'confidential' : requested;

    const watermark = await this.watermarkOf(tx, ctx, query);
    if (!watermark.ok) {
      return watermark;
    }
    const epoch = await this.ports.index.currentEpoch(tx, ctx.workspaceId);
    if (!epoch.ok) {
      return epoch;
    }
    const shaped = this.shape(query, arms);
    if (!shaped.ok) {
      return shaped;
    }
    const limit = query.limit ?? this.deps.settings.get('brain.pack.maxUnits');
    const filters = buildHardFilters({
      workspaceId: ctx.workspaceId,
      brainScopes: [],
      classificationCeiling: ceiling,
      watermark: watermark.value,
      asOf: shaped.value.asOf,
    });
    const keyHash = retrievalCacheKey({
      queryKey: hashPayload({
        query: shaped.value.cacheKey,
        touchedPaths: [...(query.touchedPaths ?? [])].sort(),
        symbols: [...(query.symbols ?? [])].sort(),
        scopes: [...query.scopes].sort(),
        limit,
        arms: { ...arms },
      }),
      workspaceId: ctx.workspaceId,
      classificationCeiling: ceiling,
      watermark: watermark.value,
      epoch: epoch.value,
      asOf: shaped.value.asOf,
    });

    if (useCache) {
      const cached = await this.ports.cache.get(tx, keyHash);
      if (!cached.ok) {
        this.deps.logger.warn('retrieval cache read failed', { code: cached.error.code });
      } else if (cached.value !== null) {
        const served = await this.serveCached(tx, ctx, cached.value, ceiling, limit);
        if (!served.ok) {
          return served;
        }
        return ok({
          result: {
            hits: served.value,
            watermark: watermark.value,
            cacheHit: true,
            degradedChannels: [],
            shaped: shaped.value,
          },
          entry: null,
        });
      }
    }

    const retrievalQuery: ShapedRetrievalQuery = {
      shaped: shaped.value,
      touchedPaths: query.touchedPaths ?? [],
      symbols: query.symbols ?? [],
      filters,
      limit: Math.max(MIN_CHANNEL_LIMIT, limit * 3),
    };
    const degraded: DegradedChannel[] = [];

    const lexicalLists: IndexCandidate[][] = [];
    for (const lexQuery of shaped.value.lex) {
      const found = await this.ports.index.lexical(tx, {
        ...retrievalQuery,
        shaped: { ...shaped.value, lex: [lexQuery] },
      });
      if (!found.ok) {
        return err(unavailable('lexical', found.error));
      }
      lexicalLists.push([...found.value]);
    }
    let structural: readonly IndexCandidate[] = [];
    if (arms.structural) {
      const found = await this.ports.index.structural(tx, retrievalQuery);
      if (!found.ok) {
        return err(unavailable('structural', found.error));
      }
      structural = found.value;
    }
    let semantic: readonly IndexCandidate[] = [];
    if (arms.semantic) {
      const found = await this.ports.index.semantic(tx, retrievalQuery);
      if (found.ok) {
        semantic = found.value;
      } else {
        this.deps.logger.warn('semantic retrieval failed; continuing without it', {
          code: found.error.code,
        });
        degraded.push('semantic');
      }
    }

    const units: UnitIndex = new Map();
    for (const list of [structural, ...lexicalLists, semantic]) {
      for (const candidate of list) {
        if (!units.has(candidate.unitId)) {
          units.set(candidate.unitId, candidate);
        }
      }
    }

    const links = new Map(
      await this.resolveLinks(
        tx,
        ctx,
        [...units.values()].map((u) => u.workspaceId),
      ),
    );
    const eligible = (unit: IndexUnit): boolean =>
      passesHardFilters(this.filterable(ctx, unit, links), filters);
    const channel = (list: readonly IndexCandidate[]): readonly string[] =>
      list.filter(eligible).map((candidate) => candidate.unitId);
    const baseLists: CandidateList[] = [
      { channel: 'structural', primary: true, ids: channel(structural) },
      ...lexicalLists.map((list, index): CandidateList => ({
        channel: 'lexical',
        primary: index === 0,
        ids: channel(list),
      })),
      { channel: 'vector', primary: true, ids: channel(semantic) },
    ];
    let fused = fuseV2(baseLists);

    const graph = await this.expand(tx, ctx, {
      arms,
      fused,
      units,
      links,
      filters,
    });
    if (!graph.ok) {
      return graph;
    }
    const graphNodes = new Map(graph.value.map((node) => [node.id, node]));
    if (graph.value.length > 0) {
      fused = fuseV2([
        ...baseLists,
        { channel: 'graph', primary: false, ids: graph.value.map((node) => node.id) },
      ]);
    }

    let order: readonly { readonly id: string; readonly rerankScore: number | null }[] = fused.map(
      (candidate) => ({ id: candidate.id, rerankScore: null }),
    );
    if (arms.rerank && fused.length > 0) {
      const window = fused.slice(0, RERANK_WINDOW);
      const scores = await this.ports.reranker.rerank({
        query: query.text,
        items: window.map((candidate) => ({
          id: candidate.id,
          text: units.get(candidate.id)?.statement ?? '',
        })),
      });
      if (scores.ok) {
        const blended = blendRerank(window, Object.fromEntries(scores.value));
        const tail = fused.slice(RERANK_WINDOW).map((candidate) => ({
          id: candidate.id,
          rerankScore: null,
        }));
        order = [
          ...blended.map((entry) => ({ id: entry.id, rerankScore: entry.rerankScore })),
          ...tail,
        ];
      } else {
        this.deps.logger.warn('rerank failed; keeping the fused order', {
          code: scores.error.code,
        });
        degraded.push('rerank');
      }
    }

    const fusedById = new Map<string, FusedCandidate>(fused.map((c) => [c.id, c]));
    const hits: RetrievalHit[] = [];
    for (const entry of order) {
      const unit = units.get(entry.id);
      const fusedEntry = fusedById.get(entry.id);
      if (unit === undefined || fusedEntry === undefined) {
        continue;
      }
      const classification = parseClassificationOrRestricted(unit.classification);
      const linked = unit.workspaceId !== ctx.workspaceId;
      if (
        !this.policyAllows(
          {
            workspaceId: unit.workspaceId,
            classification: unit.classification,
            unitStatus: unit.unitStatus,
          },
          ctx,
          ceiling,
          links,
        )
      ) {
        continue;
      }
      const node = graphNodes.get(entry.id);
      hits.push({
        unitKey: unit.unitKey,
        rev: unit.rev,
        unitId: unit.unitId,
        status: unit.unitStatus,
        confidence: unit.confidence,
        machineOnly: unit.machineOnly,
        disputed: unit.disputed,
        stale: unit.stale,
        contradictsLabel: node?.viaContradicts ?? false,
        workspaceId: unit.workspaceId,
        classification,
        statement: unit.statement,
        concepts: unit.concepts,
        successor: unit.successor,
        originBrain: unit.originBrain,
        anchors: unit.anchors,
        scoreTrace: {
          ranks: {
            lexical: fusedEntry.ranks.lexical ?? null,
            structural: fusedEntry.ranks.structural ?? null,
            vector: fusedEntry.ranks.vector ?? null,
          },
          fusedScore: fusedEntry.fusedScore,
          rerankScore: entry.rerankScore,
          hopPath: node?.hopPath ?? [],
          filtersPassed: linked ? [...BASE_FILTERS_PASSED, 'workspace_link'] : BASE_FILTERS_PASSED,
          activityFactor: unit.activityFactor,
          anchoredCommitCount28d: unit.anchoredCommitCount28d,
          confidenceMethod: unit.confidenceMethod,
          calibrationVersion: unit.calibrationVersion,
          originBrain: unit.originBrain ?? ctx.workspaceId,
        },
      });
    }
    const ranked = hits
      .map((hit, index) => ({ hit, index }))
      .sort((a, b) => statusRank(a.hit.status) - statusRank(b.hit.status) || a.index - b.index)
      .map((entry) => entry.hit)
      .slice(0, limit);

    const result: RetrievalResult = {
      hits: ranked,
      watermark: watermark.value,
      cacheHit: false,
      degradedChannels: degraded,
      shaped: shaped.value,
    };
    const entry: CachedRetrieval | null =
      useCache && degraded.length === 0
        ? {
            keyHash,
            workspaceId: ctx.workspaceId,
            scopes:
              query.scopes.length === 0
                ? [cacheScopeKey(ctx.workspaceId, '*')]
                : query.scopes.map((scope) => cacheScopeKey(ctx.workspaceId, scope)),
            watermark: watermark.value,
            epoch: epoch.value,
            hits: ranked.map(toCachedHit),
            cachedAt: this.deps.clock.now().toISOString(),
          }
        : null;
    return ok({ result, entry });
  }

  private async watermarkOf(
    tx: Tx,
    ctx: UseCaseContext,
    query: RetrievalQuery,
  ): Promise<Result<number>> {
    if (query.watermark !== undefined) {
      if (!Number.isInteger(query.watermark) || query.watermark < 0) {
        return err(appError('validation_failed', 'watermark must be a non-negative integer'));
      }
      return ok(query.watermark);
    }
    return this.ports.index.currentWatermark(tx, ctx.workspaceId);
  }

  private shape(query: RetrievalQuery, arms: RetrievalArms): Result<ShapedQuery> {
    const now = this.deps.clock.now().toISOString();
    const shaped = shapeQuery({
      raw: query.text,
      scopeTokens: query.scopes,
      semantic: arms.semantic,
      baseCommitSha: null,
      baseCommitAt: null,
      now,
    });
    if (!shaped.ok || query.asOf === undefined) {
      return shaped;
    }
    const millis = Date.parse(query.asOf);
    if (Number.isNaN(millis)) {
      return err(appError('validation_failed', 'asOf is not a valid timestamp'));
    }
    return ok({
      ...shaped.value,
      asOf: { iso: new Date(millis).toISOString(), precision: 'instant', source: 'explicit' },
    });
  }

  private filterable(
    ctx: UseCaseContext,
    unit: IndexUnit,
    links: ReadonlyMap<string, boolean>,
  ): FilterableUnit {
    const linked = unit.workspaceId !== ctx.workspaceId && links.get(unit.workspaceId) === true;
    return {
      id: unit.unitId,
      workspaceId: linked ? ctx.workspaceId : unit.workspaceId,
      brainScope: unit.brainScope,
      effectiveClassification: parseClassificationOrRestricted(unit.classification),
      status: unit.unitStatus,
      flags: unit.flags,
      changeset: unit.changeset,
      validFrom: unit.validFrom,
      validTo: unit.validTo,
    };
  }

  private policyAllows(
    state: UnitPolicyState,
    ctx: UseCaseContext,
    ceiling: Classification,
    links: ReadonlyMap<string, boolean>,
  ): boolean {
    const classification = parseClassificationOrRestricted(state.classification);
    if (classification === 'restricted' || !isAtMost(classification, ceiling)) {
      return false;
    }
    if (state.unitStatus !== 'accepted') {
      return false;
    }
    return state.workspaceId === ctx.workspaceId || links.get(state.workspaceId) === true;
  }

  private async serveCached(
    tx: Tx,
    ctx: UseCaseContext,
    cached: CachedRetrieval,
    ceiling: Classification,
    limit: number,
  ): Promise<Result<readonly RetrievalHit[]>> {
    const policy = await this.ports.index.policyOf(
      tx,
      cached.hits.map((hit) => hit.unitId),
    );
    if (!policy.ok) {
      return policy;
    }
    const links = await this.resolveLinks(
      tx,
      ctx,
      [...policy.value.values()].map((state) => state.workspaceId),
    );
    const hits: RetrievalHit[] = [];
    for (const hit of cached.hits) {
      const state = policy.value.get(hit.unitId);
      if (state === undefined || !this.policyAllows(state, ctx, ceiling, links)) {
        continue;
      }
      hits.push(fromCachedHit(hit, state));
    }
    return ok(hits.slice(0, limit));
  }

  private async expand(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly arms: RetrievalArms;
      readonly fused: readonly FusedCandidate[];
      readonly units: UnitIndex;
      readonly links: Map<string, boolean>;
      readonly filters: HardFilterSpec;
    },
  ): Promise<Result<readonly ExpandedNode[]>> {
    const hops = input.arms.ppr !== null ? MAX_GRAPH_HOPS : input.arms.graphHops;
    if (hops === 0 || input.fused.length === 0) {
      return ok([]);
    }
    const seeds = input.fused
      .slice(0, GRAPH_SEED_COUNT)
      .map((candidate) => ({ id: candidate.id, score: candidate.fusedScore }));
    const edges = new Map<string, GraphEdge[]>();
    const queried = new Set(seeds.map((seed) => seed.id));
    let frontier = [...queried].sort(compareIds);
    for (let hop = 0; hop < hops && frontier.length > 0; hop += 1) {
      const loaded = await this.ports.index.relations(tx, frontier, input.filters);
      if (!loaded.ok) {
        return err(unavailable('graph', loaded.error));
      }
      const next = new Set<string>();
      for (const edge of loaded.value) {
        const list = edges.get(edge.from) ?? [];
        list.push({ to: edge.to, kind: edge.kind });
        edges.set(edge.from, list);
        if (!input.units.has(edge.to)) {
          input.units.set(edge.to, edge.neighbour);
        }
        if (!queried.has(edge.to)) {
          queried.add(edge.to);
          next.add(edge.to);
        }
      }
      frontier = [...next].sort(compareIds);
    }
    const extra = await this.resolveLinks(
      tx,
      ctx,
      [...input.units.values()].map((unit) => unit.workspaceId),
    );
    for (const [workspaceId, allowed] of extra) {
      input.links.set(workspaceId, allowed);
    }
    const degrees = await this.ports.index.degrees(tx, [...queried].sort(compareIds));
    if (!degrees.ok) {
      return err(unavailable('graph', degrees.error));
    }
    const lookup = (id: string): FilterableUnit | null => {
      const unit = input.units.get(id);
      return unit === undefined ? null : this.filterable(ctx, unit, input.links);
    };
    const edgesOf = (id: string): readonly GraphEdge[] => edges.get(id) ?? [];
    if (input.arms.ppr !== null) {
      return ok(
        personalisedPageRank({
          seeds,
          edges: edgesOf,
          eligible: (id) => {
            const unit = lookup(id);
            return unit !== null && passesHardFilters(unit, input.filters);
          },
          damping: input.arms.ppr.damping,
          maxHops: hops,
        }),
      );
    }
    return ok(
      expandGraph({
        seeds,
        edges: edgesOf,
        degree: (id) => degrees.value.get(id) ?? 1,
        unit: lookup,
        spec: input.filters,
        maxHops: hops,
      }),
    );
  }
}

function toCachedHit(hit: RetrievalHit): CachedHit {
  return {
    unitId: hit.unitId,
    unitKey: hit.unitKey,
    rev: hit.rev,
    confidence: hit.confidence,
    machineOnly: hit.machineOnly,
    disputed: hit.disputed,
    stale: hit.stale,
    contradictsLabel: hit.contradictsLabel,
    statement: hit.statement,
    concepts: hit.concepts,
    successor: hit.successor,
    originBrain: hit.originBrain,
    anchors: hit.anchors,
    scoreTrace: hit.scoreTrace,
  };
}

function fromCachedHit(hit: CachedHit, state: UnitPolicyState): RetrievalHit {
  return {
    unitKey: hit.unitKey,
    rev: hit.rev,
    unitId: hit.unitId,
    status: state.unitStatus,
    confidence: hit.confidence,
    machineOnly: hit.machineOnly,
    disputed: hit.disputed,
    stale: hit.stale,
    contradictsLabel: hit.contradictsLabel,
    workspaceId: state.workspaceId,
    classification: parseClassificationOrRestricted(state.classification),
    statement: hit.statement,
    concepts: hit.concepts,
    successor: hit.successor,
    originBrain: hit.originBrain,
    anchors: hit.anchors,
    scoreTrace: hit.scoreTrace,
  };
}
