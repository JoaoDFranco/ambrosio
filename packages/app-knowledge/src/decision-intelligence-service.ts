// SPDX-License-Identifier: Apache-2.0
// Decision intelligence: acyclic causal edges, bounded chain tracing, precedent search, the
// transitive retraction of withdrawn support and the corroboration badge.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  DECISION_MAX_HOPS as DOMAIN_DECISION_MAX_HOPS,
  computeCorroborationBadge,
  planRetractionCascade,
  validateDecisionEdge,
  type Classification,
} from '@ambrosio/domain-knowledge';
import { appError, err, ok, toIso, type Result } from '@ambrosio/kernel';
import type { CausalKind, CorroborationBadge } from '@ambrosio/schemas';

import type {
  BadgeInputReader,
  ChainQuery,
  DecisionChainResult,
  DecisionGraphRepository,
  DecisionReadPolicy,
} from './ports/decision-graph';
import type { UnitRepository } from './ports/knowledge';
import type { RetractionCascadePort } from './ports/source-events';
import { buildRecheckProposal } from './source-event-service';
import type { ValidatedProposalPipeline } from './validated-proposal-pipeline';

export const DECISION_MAX_HOPS = DOMAIN_DECISION_MAX_HOPS;
const RRF_K = 60;
export const DEFAULT_TRACE_HOPS = DECISION_MAX_HOPS;
export const PRECEDENT_TOP_K = 5;
/** Candidates fetched per channel before fusion. */
export const PRECEDENT_CANDIDATE_LIMIT = 50;

export type DecisionEdgeInput = {
  readonly fromUnitId: string;
  readonly toUnitId: string;
  readonly causalKind: CausalKind;
  readonly rationale: string;
  readonly evidenceId: string;
};

export type DecisionPrecedent = {
  readonly unitId: string;
  readonly fusedScore: number;
  readonly ranks: Readonly<Partial<Record<'lexical' | 'vector', number>>>;
};

export type TraceRequest = {
  readonly unitKey: string;
  readonly impact: boolean;
  readonly maxHops?: number;
};

export type DecisionIntelligencePorts = {
  readonly graph: DecisionGraphRepository;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerivedInTx'>;
  readonly badges: BadgeInputReader;
  readonly unitReader: Pick<UnitRepository, 'getById' | 'listRevisions'>;
  readonly readPolicy: DecisionReadPolicy;
};

function ascending(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function clampHops(requested: number | undefined): number {
  const hops =
    requested === undefined || !Number.isFinite(requested) ? DEFAULT_TRACE_HOPS : requested;
  return Math.min(DECISION_MAX_HOPS, Math.max(1, Math.trunc(hops)));
}

function capCeiling(ceiling: Classification): Classification {
  return ceiling === 'restricted' ? 'confidential' : ceiling;
}

/** Plain reciprocal rank fusion: each list adds 1 / (k + rank) with 1-based ranks. */
export function fuseReciprocalRanks(
  lexical: readonly string[],
  vector: readonly string[],
): readonly DecisionPrecedent[] {
  const fused = new Map<string, { score: number; ranks: { lexical?: number; vector?: number } }>();
  const add = (channel: 'lexical' | 'vector', ids: readonly string[]): void => {
    ids.forEach((id, index) => {
      const rank = index + 1;
      const entry = fused.get(id) ?? { score: 0, ranks: {} };
      if (entry.ranks[channel] === undefined) {
        entry.score += 1 / (RRF_K + rank);
        entry.ranks[channel] = rank;
      }
      fused.set(id, entry);
    });
  };
  add('lexical', lexical);
  add('vector', vector);
  return [...fused.entries()]
    .map(([unitId, entry]) => ({ unitId, fusedScore: entry.score, ranks: entry.ranks }))
    .sort((a, b) => b.fusedScore - a.fusedScore || (a.unitId < b.unitId ? -1 : 1));
}

export class DecisionIntelligenceService implements RetractionCascadePort {
  private readonly deps: AppDeps;
  private readonly ports: DecisionIntelligencePorts;

  constructor(deps: AppDeps, ports: DecisionIntelligencePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Re-validates acyclicity inside the review transaction, with both endpoints locked first. */
  async acceptEdge(ctx: UseCaseContext, tx: Tx, edge: DecisionEdgeInput): Promise<Result<void>> {
    const endpoints = ascending([edge.fromUnitId, edge.toUnitId]);
    const locked = await this.ports.graph.lockUnits(tx, endpoints);
    if (!locked.ok) {
      return locked;
    }
    const existing = await this.ports.graph.edgesTouching(tx, endpoints);
    if (!existing.ok) {
      return existing;
    }
    const validated = validateDecisionEdge(edge, existing.value);
    if (!validated.ok) {
      return validated;
    }
    return this.ports.graph.insertEdge(tx, {
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      fromUnitId: edge.fromUnitId,
      toUnitId: edge.toUnitId,
      causalKind: edge.causalKind,
      rationale: edge.rationale,
      evidenceId: edge.evidenceId,
      createdAt: toIso(this.deps.clock.now()),
    });
  }

  trace(ctx: UseCaseContext, input: TraceRequest): Promise<Result<DecisionChainResult>> {
    if (input.unitKey.trim().length === 0) {
      return Promise.resolve(err(appError('validation_failed', 'a trace needs a unit key')));
    }
    return this.deps.uow.read(async (tx) => {
      const ceiling = await this.ports.readPolicy.readCeiling(tx, ctx);
      if (!ceiling.ok) {
        return ceiling;
      }
      const watermark = await this.ports.readPolicy.readWatermark(tx, ctx);
      if (!watermark.ok) {
        return watermark;
      }
      const query: ChainQuery = {
        unitKey: input.unitKey,
        maxHops: clampHops(input.maxHops),
        ceiling: capCeiling(ceiling.value),
        watermark: watermark.value,
      };
      return input.impact ? this.ports.graph.impact(tx, query) : this.ports.graph.trace(tx, query);
    });
  }

  /** Fuses the lexical and vector ranks with reciprocal rank fusion; an empty list is no error. */
  precedents(
    ctx: UseCaseContext,
    input: { readonly scenario: string },
  ): Promise<Result<readonly DecisionPrecedent[]>> {
    if (input.scenario.trim().length === 0) {
      return Promise.resolve(err(appError('validation_failed', 'a scenario must not be empty')));
    }
    return this.deps.uow.read(async (tx) => {
      const ceiling = await this.ports.readPolicy.readCeiling(tx, ctx);
      if (!ceiling.ok) {
        return ceiling;
      }
      const candidates = await this.ports.graph.precedentCandidates(tx, {
        scenario: input.scenario,
        ceiling: capCeiling(ceiling.value),
        limit: PRECEDENT_CANDIDATE_LIMIT,
      });
      if (!candidates.ok) {
        return candidates;
      }
      return ok(
        fuseReciprocalRanks(candidates.value.lexical, candidates.value.vector).slice(
          0,
          PRECEDENT_TOP_K,
        ),
      );
    });
  }

  /**
   * Withdraws every unit left without an independent, non-synthetic origin, flags the units that
   * keep support for review and stages one re-verification proposal per withdrawn unit that the
   * caller has not already proposed.
   */
  async applyRetractionCascade(
    ctx: UseCaseContext,
    tx: Tx,
    input: {
      readonly withdrawnSourceIds: readonly string[];
      readonly seedUnitIds: readonly string[];
      readonly alreadyProposed: readonly string[];
    },
  ): Promise<Result<{ withdrawn: readonly string[]; flaggedForReview: readonly string[] }>> {
    const seeds = ascending(input.seedUnitIds);
    if (seeds.length === 0) {
      return ok({ withdrawn: [], flaggedForReview: [] });
    }
    const loaded = await this.ports.graph.dependantsGraph(tx, {
      seedUnitIds: seeds,
      withdrawnSourceIds: input.withdrawnSourceIds,
    });
    if (!loaded.ok) {
      return loaded;
    }
    const graph = loaded.value;
    const plan = planRetractionCascade(graph, seeds, new Set(graph.withdrawnOriginKeys));
    const withdrawn = [...plan.staleUnitIds];
    const stale = new Set(withdrawn);

    const reached = new Set<string>(seeds);
    for (const unitId of withdrawn) {
      for (const dependant of graph.dependants.get(unitId) ?? []) {
        reached.add(dependant);
      }
    }
    const flaggedForReview = ascending([...reached].filter((unitId) => !stale.has(unitId)));

    if (withdrawn.length > 0) {
      const locked = await this.ports.graph.lockUnits(tx, ascending(withdrawn));
      if (!locked.ok) {
        return locked;
      }
      const marked = await this.ports.graph.markUpstreamWithdrawn(
        tx,
        withdrawn,
        toIso(this.deps.clock.now()),
      );
      if (!marked.ok) {
        return marked;
      }
    }

    const proposed = new Set(input.alreadyProposed);
    for (const unitId of withdrawn) {
      if (proposed.has(unitId)) {
        continue;
      }
      const staged = await this.stageRecheck(ctx, tx, unitId);
      if (!staged.ok) {
        return staged;
      }
    }
    return ok({ withdrawn, flaggedForReview });
  }

  apply(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly withdrawnSourceIds: readonly string[];
      readonly seedUnitIds: readonly string[];
      readonly alreadyProposed: readonly string[];
    },
  ): ReturnType<RetractionCascadePort['apply']> {
    return this.applyRetractionCascade(ctx, tx, input);
  }

  badgeFor(ctx: UseCaseContext, unitId: string): Promise<Result<CorroborationBadge>> {
    void ctx;
    return this.deps.uow.read(async (tx) => {
      const loaded = await this.ports.badges.load(tx, unitId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'the unit does not exist'));
      }
      return ok(computeCorroborationBadge(loaded.value));
    });
  }

  private async stageRecheck(ctx: UseCaseContext, tx: Tx, unitId: string): Promise<Result<void>> {
    const unit = await this.ports.unitReader.getById(tx, ctx.workspaceId, unitId);
    if (!unit.ok) {
      return unit;
    }
    if (unit.value === null) {
      return err(appError('not_found', 'the withdrawn unit does not exist', { unitId }));
    }
    const revisions = await this.ports.unitReader.listRevisions(tx, ctx.workspaceId, unitId);
    if (!revisions.ok) {
      return revisions;
    }
    const revision = revisions.value[revisions.value.length - 1];
    if (revision === undefined) {
      return err(appError('not_found', 'the withdrawn unit has no revision', { unitId }));
    }
    const candidate = buildRecheckProposal({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      unit: unit.value,
      revision,
      reason: 'upstream_withdrawn',
    });
    const staged = await this.ports.pipeline.stageDerivedInTx(tx, ctx, {
      proposal: candidate.proposal,
      originKey: candidate.origin.key,
    });
    if (!staged.ok) {
      return staged;
    }
    if (staged.value.status === 'discarded') {
      return err(
        appError('validation_failed', 'the re-verification proposal failed its checks', {
          reason: 'recheck_proposal_discarded',
          unitId,
          reasons: staged.value.reasons,
        }),
      );
    }
    return ok(undefined);
  }
}
