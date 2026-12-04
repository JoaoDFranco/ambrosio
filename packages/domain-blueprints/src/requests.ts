// SPDX-License-Identifier: Apache-2.0
// Require, exclude and prefer requests for discovery and plan validation.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import {
  DEFAULT_MAX_CARDS,
  firstEligibilityFailure,
  TRIAL_NOT_SHORTLISTED_REASON,
  type ConsideredAgent,
  type DiscoveryContext,
  type PrefilterAgentEntry,
  type PrefilterOptions,
  type PrefilterResult,
  type RankedRosterCard,
  type ShadowTrialBinding,
} from './prefilter';
import type { RosterCard } from './roster-card';

export const AGENT_REQUEST_MODES = ['require', 'exclude', 'prefer'] as const;
export type AgentRequestMode = (typeof AGENT_REQUEST_MODES)[number];

export const AGENT_REQUEST_SCOPES = ['work_item', 'profile'] as const;
export type AgentRequestScope = (typeof AGENT_REQUEST_SCOPES)[number];

/** Default chosen: work-item scope wins over profile for the same agent key. */
export const REQUEST_SCOPE_PRECEDENCE: readonly AgentRequestScope[] = Object.freeze([
  'work_item',
  'profile',
]);

export type AgentRequest = {
  readonly scope: AgentRequestScope;
  readonly mode: AgentRequestMode;
  readonly agentKey: string;
  readonly reason: string;
};

export type AgentWaiver = {
  readonly agentKey: string;
  readonly reason: string;
  readonly waivedBy: string;
};

export type NeedsDecisionAgent = {
  readonly status: 'needs_decision';
  readonly agentKey: string;
  readonly reason: string;
};

export type AgentSelection = {
  readonly shortlist: readonly RankedRosterCard[];
  readonly considered: readonly ConsideredAgent[];
  readonly capOverflow: readonly string[];
  readonly needsDecision: readonly NeedsDecisionAgent[];
};

export type FitReportEntry = {
  readonly agentKey: string;
  readonly used: boolean;
  readonly reason: string;
};

export type FitReport = {
  readonly entries: readonly FitReportEntry[];
};

function assertRequestScope(scope: AgentRequestScope): void {
  switch (scope) {
    case 'work_item':
    case 'profile':
      return;
    default:
      assertNever(scope);
  }
}

function assertRequestMode(mode: AgentRequestMode): void {
  switch (mode) {
    case 'require':
    case 'exclude':
    case 'prefer':
      return;
    default:
      assertNever(mode);
  }
}

const REQUEST_MODE_STRENGTH: Record<AgentRequestMode, number> = {
  prefer: 0,
  require: 1,
  exclude: 2,
};

function strongestRequestForAgent(requests: readonly AgentRequest[]): AgentRequest {
  const [first, ...rest] = requests;
  if (first === undefined) {
    throw new Error('strongestRequestForAgent requires at least one request');
  }
  let chosen = first;
  for (const candidate of rest) {
    const chosenStrength = REQUEST_MODE_STRENGTH[chosen.mode];
    const candidateStrength = REQUEST_MODE_STRENGTH[candidate.mode];
    if (candidateStrength >= chosenStrength) {
      chosen = candidate;
    }
  }
  return chosen;
}

function mergeRequestsWithinScope(scoped: readonly AgentRequest[]): readonly AgentRequest[] {
  const byAgent = new Map<string, AgentRequest[]>();
  for (const request of scoped) {
    const list = byAgent.get(request.agentKey) ?? [];
    list.push(request);
    byAgent.set(request.agentKey, list);
  }
  return Object.freeze([...byAgent.values()].map((group) => strongestRequestForAgent(group)));
}

function detectScopeConflicts(requests: readonly AgentRequest[]): AppError | null {
  for (const scope of AGENT_REQUEST_SCOPES) {
    const scoped = requests.filter((request) => request.scope === scope);
    const byAgent = new Map<string, AgentRequestMode[]>();
    for (const request of scoped) {
      const modes = byAgent.get(request.agentKey) ?? [];
      modes.push(request.mode);
      byAgent.set(request.agentKey, modes);
    }
    for (const [agentKey, modes] of byAgent) {
      if (modes.includes('require') && modes.includes('exclude')) {
        return appError('conflict', 'Require and exclude conflict for the same agent', {
          agentKey,
          scope,
        });
      }
    }
  }
  return null;
}

/** Merges profile defaults with work-item overrides and rejects same-scope conflicts. */
export function resolveAgentRequests(
  requests: readonly AgentRequest[],
): Result<readonly AgentRequest[], AppError> {
  for (const request of requests) {
    assertRequestScope(request.scope);
    assertRequestMode(request.mode);
  }
  const conflict = detectScopeConflicts(requests);
  if (conflict !== null) {
    return err(conflict);
  }

  const merged = new Map<string, AgentRequest>();
  for (const scope of [...REQUEST_SCOPE_PRECEDENCE].reverse()) {
    const scoped = requests.filter((request) => request.scope === scope);
    for (const request of mergeRequestsWithinScope(scoped)) {
      merged.set(request.agentKey, request);
    }
  }
  const resolved = [...merged.values()].sort((left, right) =>
    left.agentKey.localeCompare(right.agentKey),
  );
  return ok(Object.freeze(resolved));
}

function entryByKey(
  entries: readonly PrefilterAgentEntry[],
  agentKey: string,
): PrefilterAgentEntry | undefined {
  return entries.find((entry) => entry.card.key === agentKey);
}

function rankedByKey(shortlist: readonly RankedRosterCard[]): Map<string, RankedRosterCard> {
  return new Map(shortlist.map((ranked) => [ranked.card.key, ranked]));
}

function removeExcluded(
  shortlist: RankedRosterCard[],
  excludedKeys: readonly string[],
  considered: ConsideredAgent[],
): RankedRosterCard[] {
  const excluded = new Set(excludedKeys);
  const kept: RankedRosterCard[] = [];
  for (const ranked of shortlist) {
    if (excluded.has(ranked.card.key)) {
      considered.push(
        Object.freeze({
          agentKey: ranked.card.key,
          reason: 'excluded by request',
        }),
      );
      continue;
    }
    kept.push(ranked);
  }
  return kept;
}

function compareRanked(left: RankedRosterCard, right: RankedRosterCard): number {
  if (left.relevanceScore !== right.relevanceScore) {
    return right.relevanceScore - left.relevanceScore;
  }
  return left.card.key.localeCompare(right.card.key);
}

function enforceCap(
  shortlist: RankedRosterCard[],
  requiredKeys: ReadonlySet<string>,
  maxCards: number,
  capOverflow: string[],
): RankedRosterCard[] {
  if (shortlist.length <= maxCards) {
    return shortlist;
  }
  const sorted = [...shortlist].sort(compareRanked);
  const required = sorted.filter((ranked) => requiredKeys.has(ranked.card.key));
  const optional = sorted.filter((ranked) => !requiredKeys.has(ranked.card.key));
  const room = Math.max(maxCards - required.length, 0);
  const keptOptional = optional.slice(0, room);
  for (const dropped of optional.slice(room)) {
    capOverflow.push(dropped.card.key);
  }
  const next = [...required, ...keptOptional].sort(compareRanked);
  return next;
}

function shadowReason(binding: ShadowTrialBinding): string {
  return `shadow trial beside trusted ${binding.trustedAgentKey} for role ${binding.role}; output shown, not used`;
}

/** Applies resolved requests to a pre-filter shortlist, enforcing requires and excludes. */
export function applyAgentRequests(
  prefilter: PrefilterResult,
  entries: readonly PrefilterAgentEntry[],
  resolved: readonly AgentRequest[],
  context: DiscoveryContext,
  options: PrefilterOptions = {},
): AgentSelection {
  const maxCards = options.maxCards ?? DEFAULT_MAX_CARDS;
  const considered: ConsideredAgent[] = [...prefilter.considered];
  const capOverflow: string[] = [];
  const needsDecision: NeedsDecisionAgent[] = [];

  const excluded = resolved.filter((request) => request.mode === 'exclude').map((r) => r.agentKey);
  const required = resolved.filter((request) => request.mode === 'require');
  const requiredKeys = new Set(required.map((request) => request.agentKey));

  let shortlist = removeExcluded([...prefilter.shortlist], excluded, considered);
  const present = rankedByKey(shortlist);

  for (const request of required) {
    if (present.has(request.agentKey)) {
      continue;
    }
    const entry = entryByKey(entries, request.agentKey);
    if (entry === undefined) {
      needsDecision.push(
        Object.freeze({
          status: 'needs_decision',
          agentKey: request.agentKey,
          reason: 'required agent is not installed',
        }),
      );
      continue;
    }
    const failure = firstEligibilityFailure(
      entry,
      context,
      {
        ...options,
        namedAgentKeys: Object.freeze([...(options.namedAgentKeys ?? []), request.agentKey]),
      },
      entries,
    );
    if (failure !== null) {
      needsDecision.push(
        Object.freeze({
          status: 'needs_decision',
          agentKey: request.agentKey,
          reason: failure.reason,
        }),
      );
      continue;
    }
    shortlist.push(
      Object.freeze({
        card: entry.card,
        relevanceScore: Number.MAX_SAFE_INTEGER,
      }),
    );
  }

  shortlist = enforceCap(shortlist, requiredKeys, maxCards, capOverflow);
  for (const key of capOverflow) {
    considered.push(
      Object.freeze({
        agentKey: key,
        reason: `cap overflow: dropped to keep required agents within ${maxCards}`,
      }),
    );
  }

  return Object.freeze({
    shortlist: Object.freeze(shortlist),
    considered: Object.freeze(considered),
    capOverflow: Object.freeze(capOverflow),
    needsDecision: Object.freeze(needsDecision),
  });
}

export type AgentSelectionSnapshot = {
  readonly selectedAgentKeys: readonly string[];
  readonly waivers: readonly AgentWaiver[];
};

function waiverSatisfiesRequired(waiver: AgentWaiver, agentKey: string): boolean {
  return (
    waiver.agentKey === agentKey &&
    waiver.reason.trim().length > 0 &&
    waiver.waivedBy.trim().length > 0
  );
}

/** Ensures every required agent is selected or waived. */
export function validateAgentSelection(
  selection: AgentSelectionSnapshot,
  resolved: readonly AgentRequest[],
): Result<void, AppError> {
  const excludedKeys = new Set(
    resolved.filter((request) => request.mode === 'exclude').map((request) => request.agentKey),
  );
  for (const agentKey of selection.selectedAgentKeys) {
    if (excludedKeys.has(agentKey)) {
      return err(
        appError('invariant_violated', 'Excluded agent appears in selection', { agentKey }),
      );
    }
  }

  const required = resolved.filter((request) => request.mode === 'require');
  for (const request of required) {
    const selected = selection.selectedAgentKeys.includes(request.agentKey);
    const matchingWaivers = selection.waivers.filter(
      (waiver) => waiver.agentKey === request.agentKey,
    );
    const waived = matchingWaivers.some((waiver) =>
      waiverSatisfiesRequired(waiver, request.agentKey),
    );
    if (!waived && matchingWaivers.length > 0) {
      return err(
        appError('validation_failed', 'Waiver must include non-empty reason and waivedBy', {
          agentKey: request.agentKey,
        }),
      );
    }
    if (!selected && !waived) {
      return err(
        appError('invariant_violated', 'Required agent missing from selection without waiver', {
          agentKey: request.agentKey,
        }),
      );
    }
  }
  return ok(undefined);
}

function notUsedReason(
  agentKey: string,
  card: RosterCard | undefined,
  context: DiscoveryContext,
): string {
  if (card === undefined) {
    return `not used: ${agentKey}, agent not installed`;
  }
  const primaryWhenToUse = card.whenToUse[0]?.trim();
  if (primaryWhenToUse !== undefined && primaryWhenToUse.length > 0) {
    return `not used: ${agentKey}, ${primaryWhenToUse} does not match the ${context.workKind} work in the dossier`;
  }
  return `not used: ${agentKey}, no matching change in dossier for ${context.workKind}`;
}

/** Builds used and not-used reasons for shortlisted and considered agents. */
export function buildFitReport(input: {
  readonly selection: AgentSelection;
  readonly resolved: readonly AgentRequest[];
  readonly entries: readonly PrefilterAgentEntry[];
  readonly context: DiscoveryContext;
  readonly shadowTrials?: readonly ShadowTrialBinding[];
  readonly selectedForPlan: readonly string[];
}): Result<FitReport, AppError> {
  const excluded = new Set(
    input.resolved
      .filter((request) => request.mode === 'exclude')
      .map((request) => request.agentKey),
  );
  const shadowByTrial = new Map(
    (input.shadowTrials ?? []).map((binding) => [binding.trialAgentKey, binding]),
  );
  const isTrustedInstalledPeer = (trustedAgentKey: string): boolean => {
    const peer = input.entries.find((entry) => entry.card.key === trustedAgentKey);
    return peer !== undefined && peer.install.status === 'trusted';
  };
  const selected = new Set(input.selectedForPlan);
  const seen = new Set<string>();
  const report: FitReportEntry[] = [];

  const pushEntry = (agentKey: string, used: boolean, reason: string): Result<void, AppError> => {
    if (reason.trim().length === 0) {
      return err(
        appError('validation_failed', 'Considered agent reason must not be empty', { agentKey }),
      );
    }
    report.push(Object.freeze({ agentKey, used, reason }));
    return ok(undefined);
  };

  for (const ranked of input.selection.shortlist) {
    seen.add(ranked.card.key);
    if (excluded.has(ranked.card.key)) {
      continue;
    }
    const shadow = shadowByTrial.get(ranked.card.key);
    if (shadow !== undefined) {
      if (!isTrustedInstalledPeer(shadow.trustedAgentKey)) {
        const write = pushEntry(ranked.card.key, false, TRIAL_NOT_SHORTLISTED_REASON);
        if (!write.ok) {
          return err(write.error);
        }
        continue;
      }
      const trustedSelected = selected.has(shadow.trustedAgentKey);
      if (!trustedSelected) {
        const write = pushEntry(
          ranked.card.key,
          false,
          `shadow trial requires trusted ${shadow.trustedAgentKey} for role ${shadow.role}`,
        );
        if (!write.ok) {
          return err(write.error);
        }
        continue;
      }
      const write = pushEntry(ranked.card.key, false, shadowReason(shadow));
      if (!write.ok) {
        return err(write.error);
      }
      continue;
    }
    const used = selected.has(ranked.card.key);
    const reason = used
      ? `used: matches dossier ${input.context.workKind}`
      : notUsedReason(ranked.card.key, ranked.card, input.context);
    const write = pushEntry(ranked.card.key, used, reason);
    if (!write.ok) {
      return err(write.error);
    }
  }

  for (const considered of input.selection.considered) {
    if (seen.has(considered.agentKey)) {
      continue;
    }
    seen.add(considered.agentKey);
    const write = pushEntry(considered.agentKey, false, considered.reason);
    if (!write.ok) {
      return err(write.error);
    }
  }

  return ok(Object.freeze({ entries: Object.freeze(report) }));
}
