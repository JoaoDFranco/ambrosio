// SPDX-License-Identifier: Apache-2.0
// Deterministic discovery pre-filter: eligibility checks and relevance ranking.

import type { AgentInstall } from './agent-package';
import type { Lane } from './blueprint';
import {
  computePermissionGrant,
  permissionRequestFromManifest,
  type PermissionPolicy,
} from './permissions';
import type { RosterCard } from './roster-card';
import { canRunAgent } from './trust';

export const DEFAULT_MAX_CARDS = 20 as const;

export const TRIAL_NOT_SHORTLISTED_REASON =
  'trial: runs only when named or in shadow mode' as const;

export type DiscoveryContext = {
  readonly workKind: string;
  readonly repos: readonly string[];
  readonly stack: readonly string[];
  readonly touchedPaths: readonly string[];
  readonly availableTools: readonly string[];
  readonly requiredLane: Lane;
  readonly lockedPolicy: PermissionPolicy;
  readonly allowlists: PermissionPolicy;
};

export type ShadowTrialBinding = {
  readonly trialAgentKey: string;
  readonly trustedAgentKey: string;
  readonly role: string;
};

export type PrefilterOptions = {
  readonly maxCards?: number;
  readonly namedAgentKeys?: readonly string[];
  readonly shadowTrials?: readonly ShadowTrialBinding[];
  readonly preferredAgentKeys?: readonly string[];
};

export type ConsideredAgent = {
  readonly agentKey: string;
  readonly reason: string;
};

export type InstallSuggestion = {
  readonly kind: 'suggest_install';
  readonly agentKey: string;
  readonly reason: string;
};

export type RankedRosterCard = {
  readonly card: RosterCard;
  readonly relevanceScore: number;
};

export type PrefilterResult = {
  readonly shortlist: readonly RankedRosterCard[];
  readonly considered: readonly ConsideredAgent[];
  readonly suggestions: readonly InstallSuggestion[];
};

export type PrefilterAgentEntry = {
  readonly card: RosterCard;
  readonly install: AgentInstall;
};

type EligibilityFailure = {
  readonly reason: string;
};

function normaliseToken(value: string): string {
  return value.trim().toLowerCase();
}

function scopeTokens(card: RosterCard): readonly string[] {
  return Object.freeze([
    ...card.whenToUse,
    ...card.notFor,
    ...card.bagSummary.mainScopes,
    ...card.inputs,
    ...card.outputs,
  ]);
}

function matchesAny(haystack: readonly string[], needles: readonly string[]): boolean {
  if (needles.length === 0) {
    return true;
  }
  const normalizedNeedles = needles.map(normaliseToken);
  return haystack.some((entry) => {
    const token = normaliseToken(entry);
    return normalizedNeedles.some(
      (needle) => token.includes(needle) || needle.includes(token) || token === needle,
    );
  });
}

function matchesWorkKind(card: RosterCard, workKind: string): boolean {
  const kind = normaliseToken(workKind);
  if (card.whenToUse.length === 0) {
    return true;
  }
  return card.whenToUse.some((entry) => {
    const token = normaliseToken(entry);
    return token.includes(kind) || kind.includes(token);
  });
}

function matchesRepoAndStack(card: RosterCard, context: DiscoveryContext): boolean {
  const scopes = scopeTokens(card);
  const repoOk =
    context.repos.length === 0 ||
    matchesAny(
      scopes,
      context.repos.flatMap((repo) => {
        const parts = repo.split('/');
        return [repo, parts[parts.length - 1] ?? repo];
      }),
    );
  const stackOk = context.stack.length === 0 || matchesAny(scopes, context.stack);
  return repoOk && stackOk;
}

function matchesAvailableTools(card: RosterCard, availableTools: readonly string[]): boolean {
  if (card.toolsNeeded.length === 0) {
    return true;
  }
  const available = new Set(availableTools.map(normaliseToken));
  return card.toolsNeeded.every((tool) => available.has(normaliseToken(tool)));
}

function permissionsAllowed(entry: PrefilterAgentEntry, context: DiscoveryContext): boolean {
  const requested = permissionRequestFromManifest({
    shell: [...entry.install.package.manifest.spec.permissions.shell],
    mcp: [...entry.install.package.manifest.spec.permissions.mcp],
    network: entry.install.package.manifest.spec.permissions.network,
    scripts: [...entry.install.package.manifest.spec.permissions.scripts],
  });
  const grant = computePermissionGrant(requested, context.lockedPolicy, context.allowlists);
  return grant.denied.length === 0;
}

function isNamedAgent(agentKey: string, options: PrefilterOptions): boolean {
  if ((options.namedAgentKeys ?? []).includes(agentKey)) {
    return true;
  }
  return (options.preferredAgentKeys ?? []).includes(agentKey);
}

function trustedPeerForShadow(
  binding: ShadowTrialBinding,
  entries: readonly PrefilterAgentEntry[],
): PrefilterAgentEntry | undefined {
  const peer = entries.find((entry) => entry.card.key === binding.trustedAgentKey);
  if (peer === undefined || peer.install.status !== 'trusted') {
    return undefined;
  }
  return peer;
}

function shadowBindingForTrial(
  agentKey: string,
  entries: readonly PrefilterAgentEntry[],
  options: PrefilterOptions,
): ShadowTrialBinding | undefined {
  const binding = (options.shadowTrials ?? []).find(
    (candidate) => candidate.trialAgentKey === agentKey,
  );
  if (binding === undefined) {
    return undefined;
  }
  if (trustedPeerForShadow(binding, entries) === undefined) {
    return undefined;
  }
  return binding;
}

function trialMayShortlist(
  entry: PrefilterAgentEntry,
  entries: readonly PrefilterAgentEntry[],
  options: PrefilterOptions,
): { readonly allowed: boolean; readonly shadow: boolean } {
  const named = isNamedAgent(entry.card.key, options);
  const binding = shadowBindingForTrial(entry.card.key, entries, options);
  const shadow = binding !== undefined;
  const decision = canRunAgent(entry.install, { namedByUser: named, shadow });
  return Object.freeze({ allowed: decision.allowed, shadow: decision.shadowOutputNotUsed });
}

/** Returns the first failing eligibility check for an installed agent, if any. */
export function firstEligibilityFailure(
  entry: PrefilterAgentEntry,
  context: DiscoveryContext,
  options: PrefilterOptions = {},
  entries: readonly PrefilterAgentEntry[] = [],
): EligibilityFailure | null {
  if (entry.install.status === 'disabled') {
    return { reason: 'disabled' };
  }
  if (!matchesWorkKind(entry.card, context.workKind)) {
    return { reason: `work kind: no match for ${context.workKind}` };
  }
  if (!matchesRepoAndStack(entry.card, context)) {
    return { reason: 'repository languages and stack: no dossier match' };
  }
  if (!matchesAvailableTools(entry.card, context.availableTools)) {
    return { reason: 'tools: required tool not available' };
  }
  if (!permissionsAllowed(entry, context)) {
    return { reason: 'permissions: policy denies a required permission' };
  }
  if (entry.card.lane !== context.requiredLane) {
    return {
      reason: `lane: requires ${entry.card.lane}, dossier expects ${context.requiredLane}`,
    };
  }
  if (entry.install.status === 'trial') {
    const trial = trialMayShortlist(entry, entries, options);
    if (!trial.allowed) {
      return { reason: TRIAL_NOT_SHORTLISTED_REASON };
    }
  }
  return null;
}

function relevanceScore(
  card: RosterCard,
  context: DiscoveryContext,
  preferredKeys: readonly string[],
): number {
  let score = 0;
  if (matchesWorkKind(card, context.workKind)) {
    score += 8;
  }
  if (matchesAny(scopeTokens(card), context.repos)) {
    score += 4;
  }
  if (matchesAny(scopeTokens(card), context.stack)) {
    score += 4;
  }
  for (const path of context.touchedPaths) {
    if (matchesAny(scopeTokens(card), [path])) {
      score += 2;
    }
  }
  if (preferredKeys.includes(card.key)) {
    score += 16;
  }
  return score;
}

function compareRanked(left: RankedRosterCard, right: RankedRosterCard): number {
  if (left.relevanceScore !== right.relevanceScore) {
    return right.relevanceScore - left.relevanceScore;
  }
  return left.card.key.localeCompare(right.card.key);
}

/** Deterministic eligibility filtering and relevance ranking for discovery. */
export function prefilterAgents(
  entries: readonly PrefilterAgentEntry[],
  context: DiscoveryContext,
  options: PrefilterOptions = {},
): PrefilterResult {
  const maxCards = options.maxCards ?? DEFAULT_MAX_CARDS;
  const preferredKeys = options.preferredAgentKeys ?? [];
  const considered: ConsideredAgent[] = [];
  const eligible: RankedRosterCard[] = [];

  for (const entry of entries) {
    const failure = firstEligibilityFailure(entry, context, options, entries);
    if (failure !== null) {
      considered.push(Object.freeze({ agentKey: entry.card.key, reason: failure.reason }));
      continue;
    }
    eligible.push(
      Object.freeze({
        card: entry.card,
        relevanceScore: relevanceScore(entry.card, context, preferredKeys),
      }),
    );
  }

  eligible.sort(compareRanked);
  const shortlist = eligible.slice(0, maxCards);
  const overflow = eligible.slice(maxCards);
  for (const dropped of overflow) {
    considered.push(
      Object.freeze({
        agentKey: dropped.card.key,
        reason: `not shortlisted: ranked below top ${maxCards}`,
      }),
    );
  }

  return Object.freeze({
    shortlist: Object.freeze(shortlist),
    considered: Object.freeze(considered),
    suggestions: Object.freeze([]),
  });
}

export type SuggestInstallInput = {
  readonly agentKey: string;
  readonly reason: string;
};

/** Records catalogue agents that fit a step but are not installed. */
export function suggestInstallAgents(
  suggestions: readonly SuggestInstallInput[],
): readonly InstallSuggestion[] {
  return Object.freeze(
    suggestions.map((entry) =>
      Object.freeze({
        kind: 'suggest_install' as const,
        agentKey: entry.agentKey,
        reason: entry.reason,
      }),
    ),
  );
}
