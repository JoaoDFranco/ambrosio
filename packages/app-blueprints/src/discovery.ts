// SPDX-License-Identifier: Apache-2.0
// Agent discovery for the Orchestrator: roster cards, deterministic pre-filter, requests and fit.
// Required agents are never dropped silently and excluded agents never appear.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import {
  prefilterAgents,
  suggestInstallAgents,
  type ConsideredAgent,
  type DiscoveryContext,
  type InstallSuggestion,
  type PrefilterAgentEntry,
  type ShadowTrialBinding,
} from '@ambrosio/domain-blueprints';
import {
  applyAgentRequests,
  buildFitReport,
  resolveAgentRequests,
  validateAgentSelection,
  type AgentRequest,
  type AgentSelection,
  type AgentWaiver,
  type FitReport,
  type FitReportEntry,
  type NeedsDecisionAgent,
} from '@ambrosio/domain-blueprints';
import {
  buildRosterCard,
  renderRosterCard,
  type RosterCard,
  type RosterCardBagSummary,
} from '@ambrosio/domain-blueprints';

import type { BagPorts, StoredReferenceRow } from './ports/bags.js';

export type { BagPorts } from './ports/bags.js';

/** Number of scopes shown in a card's bag summary. */
export const BAG_SUMMARY_MAX_SCOPES = 3;

export type RosterContext = {
  readonly discovery: DiscoveryContext;
  readonly requests: readonly AgentRequest[];
  readonly namedAgentKeys?: readonly string[];
  readonly shadowTrials?: readonly ShadowTrialBinding[];
};

export type RenderedRosterCard = {
  readonly card: RosterCard;
  readonly text: string;
  readonly relevanceScore: number;
};

export type RosterResult = {
  readonly context: RosterContext;
  readonly resolved: readonly AgentRequest[];
  readonly cards: readonly RenderedRosterCard[];
  readonly selection: AgentSelection;
  readonly considered: readonly ConsideredAgent[];
  readonly needsDecision: readonly NeedsDecisionAgent[];
  readonly suggestions: readonly InstallSuggestion[];
};

export type PlanAgentSelection = {
  readonly roster: RosterResult;
  readonly selectedAgentKeys: readonly string[];
  readonly waivers: readonly AgentWaiver[];
  /** Reasons the plan gives for agents it considered but did not use. */
  readonly notUsedReasons?: Readonly<Record<string, string>>;
};

function bagSummary(rows: readonly StoredReferenceRow[], agentKey: string): RosterCardBagSummary {
  const own = rows.filter(
    (row) => row.reference.agents.includes(agentKey) && row.reference.status !== 'retired',
  );
  const active = own.filter((row) => row.reference.status === 'active').length;
  const stale = own.filter((row) => row.reference.status === 'stale').length;
  const scopeCounts = new Map<string, number>();
  for (const row of own) {
    const scope = row.reference.appliesWhen;
    for (const value of [...(scope.languages ?? []), ...(scope.labels ?? [])]) {
      scopeCounts.set(value, (scopeCounts.get(value) ?? 0) + 1);
    }
  }
  const mainScopes = [...scopeCounts.entries()]
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, BAG_SUMMARY_MAX_SCOPES)
    .map(([scope]) => scope);
  const freshness = own.length === 0 ? 'empty' : stale === 0 ? 'fresh' : `${stale} stale`;
  return Object.freeze({
    size: active,
    freshness,
    mainScopes: Object.freeze(mainScopes),
  });
}

/** Builds roster cards and the Orchestrator's shortlist; explains every agent it leaves out. */
export class DiscoveryService {
  private readonly deps: AppDeps;
  private readonly ports: BagPorts;

  constructor(deps: AppDeps, ports: BagPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async rosterFor(
    ctx: UseCaseContext,
    context: RosterContext,
  ): Promise<Result<RosterResult, AppError>> {
    const resolved = resolveAgentRequests(context.requests);
    if (!resolved.ok) {
      return err(resolved.error);
    }
    const entries = await this.loadEntries(ctx);
    if (!entries.ok) {
      return err(entries.error);
    }
    const options = {
      maxCards: this.deps.settings.get('discovery.maxCards'),
      namedAgentKeys: context.namedAgentKeys ?? [],
      shadowTrials: context.shadowTrials ?? [],
      preferredAgentKeys: resolved.value
        .filter((request) => request.mode === 'prefer')
        .map((request) => request.agentKey),
    };
    const enabled = entries.value.filter((entry) => entry.install.status !== 'disabled');
    const prefilter = prefilterAgents(enabled, context.discovery, options);
    const applied = applyAgentRequests(
      prefilter,
      entries.value,
      resolved.value,
      context.discovery,
      options,
    );

    const excluded = new Set(
      resolved.value.filter((r) => r.mode === 'exclude').map((r) => r.agentKey),
    );
    const shortlist = applied.shortlist.filter((ranked) => !excluded.has(ranked.card.key));
    const shortlisted = new Set(shortlist.map((ranked) => ranked.card.key));
    const considered = applied.considered.filter(
      (entry) => !excluded.has(entry.agentKey) && !shortlisted.has(entry.agentKey),
    );
    const selection: AgentSelection = Object.freeze({
      shortlist: Object.freeze(shortlist),
      considered: Object.freeze(considered),
      capOverflow: applied.capOverflow,
      needsDecision: applied.needsDecision,
    });

    const suggested = await this.ports.catalogueSuggestions.suggest(ctx, context.discovery);
    if (!suggested.ok) {
      return err(suggested.error);
    }
    const installed = new Set(entries.value.map((entry) => entry.card.key));
    const suggestions = suggestInstallAgents(
      suggested.value.filter((s) => !installed.has(s.agentKey) && !excluded.has(s.agentKey)),
    );

    const cardTokens = this.deps.settings.get('discovery.cardTokens');
    const cards = shortlist.map((ranked) =>
      Object.freeze({
        card: ranked.card,
        text: renderRosterCard(ranked.card, cardTokens),
        relevanceScore: ranked.relevanceScore,
      }),
    );
    return ok(
      Object.freeze({
        context,
        resolved: resolved.value,
        cards: Object.freeze(cards),
        selection,
        considered: selection.considered,
        needsDecision: applied.needsDecision,
        suggestions,
      }),
    );
  }

  async fitReport(
    ctx: UseCaseContext,
    selection: PlanAgentSelection,
    requests: readonly AgentRequest[],
  ): Promise<Result<FitReport, AppError>> {
    const resolved = resolveAgentRequests(requests);
    if (!resolved.ok) {
      return err(resolved.error);
    }
    const valid = validateAgentSelection(
      { selectedAgentKeys: selection.selectedAgentKeys, waivers: selection.waivers },
      resolved.value,
    );
    if (!valid.ok) {
      return err(valid.error);
    }
    const entries = await this.loadEntries(ctx);
    if (!entries.ok) {
      return err(entries.error);
    }
    const built = buildFitReport({
      selection: selection.roster.selection,
      resolved: resolved.value,
      entries: entries.value,
      context: selection.roster.context.discovery,
      shadowTrials: selection.roster.context.shadowTrials ?? [],
      selectedForPlan: selection.selectedAgentKeys,
    });
    if (!built.ok) {
      return err(built.error);
    }

    const overrides = selection.notUsedReasons ?? {};
    const selected = new Set(selection.selectedAgentKeys);
    const report: FitReportEntry[] = [];
    const seen = new Set<string>();
    const push = (agentKey: string, used: boolean, reason: string): Result<void, AppError> => {
      if (!used && reason.trim().length === 0) {
        return err(appError('validation_failed', 'Not-used agent needs a reason', { agentKey }));
      }
      seen.add(agentKey);
      report.push(Object.freeze({ agentKey, used, reason }));
      return ok(undefined);
    };
    for (const entry of built.value.entries) {
      const reason =
        !entry.used && Object.hasOwn(overrides, entry.agentKey)
          ? overrides[entry.agentKey]
          : entry.reason;
      const pushed = push(entry.agentKey, entry.used, reason ?? '');
      if (!pushed.ok) {
        return err(pushed.error);
      }
    }
    for (const pending of selection.roster.needsDecision) {
      if (seen.has(pending.agentKey)) {
        continue;
      }
      const waiver = selection.waivers.find((w) => w.agentKey === pending.agentKey);
      const used = selected.has(pending.agentKey);
      const reason = used
        ? `used: required; ${pending.reason}`
        : (waiver?.reason ?? overrides[pending.agentKey] ?? pending.reason);
      const pushed = push(pending.agentKey, used, reason);
      if (!pushed.ok) {
        return err(pushed.error);
      }
    }
    for (const waiver of selection.waivers) {
      if (!seen.has(waiver.agentKey) && !selected.has(waiver.agentKey)) {
        const pushed = push(waiver.agentKey, false, `waived: ${waiver.reason}`);
        if (!pushed.ok) {
          return err(pushed.error);
        }
      }
    }
    return ok(Object.freeze({ entries: Object.freeze(report) }));
  }

  private async loadEntries(
    ctx: UseCaseContext,
  ): Promise<Result<readonly PrefilterAgentEntry[], AppError>> {
    const installed = await this.ports.agents.listInstalled(ctx);
    if (!installed.ok) {
      return err(installed.error);
    }
    const keys = installed.value.map((agent) => agent.install.agentKey);
    const rows = await this.deps.uow.read((tx) => this.ports.references.listForAgents(tx, keys));
    if (!rows.ok) {
      return err(rows.error);
    }
    const entries: PrefilterAgentEntry[] = [];
    for (const agent of installed.value) {
      const stats = await this.ports.stats.statsFor(ctx, agent.install.agentKey);
      if (!stats.ok) {
        return err(stats.error);
      }
      const card = buildRosterCard(agent.install.package, agent.install, {
        lane: agent.lane,
        modelClass: agent.modelClass,
        evalScore: stats.value.evalScore,
        trackRecord: stats.value.trackRecord,
        bagSummary: bagSummary(rows.value, agent.install.agentKey),
      });
      entries.push(Object.freeze({ card, install: agent.install }));
    }
    return ok(Object.freeze(entries));
  }
}
