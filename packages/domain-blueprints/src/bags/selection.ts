// SPDX-License-Identifier: Apache-2.0
// Deterministic knowledge-bag reference selection for a plan step.

import { assertNever, estimateTokens, hashPayload } from '@ambrosio/kernel';
import type { KnowledgeReference } from '@ambrosio/schemas';

import { selectExplorationReference } from '../bag-ucb-slot';

import { compareCodeUnits, parseReferenceRevision, referenceIdentity } from './reference';

export const DEFAULT_BAG_TOKEN_BUDGET = 1500;

export type KnowledgeBag = {
  readonly agentKey: string;
  readonly references: readonly KnowledgeReference[];
  readonly hiddenKeys?: readonly string[];
};

export type StepSelectionContext = {
  readonly repos?: readonly string[];
  readonly paths?: readonly string[];
  readonly languages?: readonly string[];
  readonly flavours?: readonly string[];
  readonly labels?: readonly string[];
  readonly relevanceText?: string;
};

/** Reserves a share of the token budget for one exploration pick ahead of greedy selection. */
export type ExplorationOptions = {
  readonly share: number;
  /** Total outcomes recorded across the bag, the exploration time horizon. */
  readonly t: number;
  readonly workItemId: string;
  readonly scopeLocked: boolean;
  readonly highRisk: boolean;
  /** Outcome counts by reference key; missing keys count as zero outcomes. */
  readonly outcomesByKey: Readonly<Record<string, number>>;
};

export type SelectReferencesOptions = {
  readonly useCandidates?: boolean;
  readonly tokenBudget?: number;
  readonly exploration?: ExplorationOptions;
};

export type SelectedReferenceEntry = {
  readonly keyAtRevision: string;
  readonly key: string;
  readonly revision: number;
  readonly unconfirmed?: boolean;
};

export type ReferenceSelection = {
  readonly included: readonly SelectedReferenceEntry[];
  readonly bagSnapshotHash: string;
  readonly totalTokens: number;
};

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index);
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          pattern += '(?:.*/)?';
          index += 2;
        } else {
          pattern += '.*';
          index += 1;
        }
      } else {
        pattern += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      pattern += '[^/]';
      continue;
    }
    pattern += escapeRegexLiteral(char);
  }
  pattern += '$';
  return new RegExp(pattern, 'u');
}

function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  for (const glob of globs) {
    if (globToRegExp(glob).test(path)) {
      return true;
    }
  }
  return false;
}

/**
 * A dimension the reference does not declare always matches. A declared dimension fails closed:
 * it matches only when the step supplies at least one overlapping value.
 */
function intersects(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || left.length === 0) {
    return true;
  }
  if (right === undefined || right.length === 0) {
    return false;
  }
  const rightSet = new Set(right);
  for (const value of left) {
    if (rightSet.has(value)) {
      return true;
    }
  }
  return false;
}

function scopeMatches(reference: KnowledgeReference, step: StepSelectionContext): boolean {
  const scope = reference.appliesWhen;
  if (!intersects(scope.repos, step.repos)) {
    return false;
  }
  if (!intersects(scope.languages, step.languages)) {
    return false;
  }
  if (!intersects(scope.flavours, step.flavours)) {
    return false;
  }
  if (!intersects(scope.labels, step.labels)) {
    return false;
  }
  if (scope.paths !== undefined && scope.paths.length > 0) {
    const stepPaths = step.paths ?? [];
    if (stepPaths.length === 0) {
      return false;
    }
    let matched = false;
    for (const path of stepPaths) {
      if (matchesAnyGlob(path, scope.paths)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return false;
    }
  }
  return true;
}

function tokenCount(reference: KnowledgeReference): number {
  return estimateTokens(reference.body) + estimateTokens(JSON.stringify(reference.pointers));
}

function relevanceScore(reference: KnowledgeReference, step: StepSelectionContext): number {
  let score = 0;
  const scope = reference.appliesWhen;
  if (step.labels !== undefined && scope.labels !== undefined) {
    const labelSet = new Set(step.labels);
    for (const label of scope.labels) {
      if (labelSet.has(label)) {
        score += 4;
      }
    }
  }
  if (step.languages !== undefined && scope.languages !== undefined) {
    const languageSet = new Set(step.languages);
    for (const language of scope.languages) {
      if (languageSet.has(language)) {
        score += 3;
      }
    }
  }
  if (step.flavours !== undefined && scope.flavours !== undefined) {
    const flavourSet = new Set(step.flavours);
    for (const flavour of scope.flavours) {
      if (flavourSet.has(flavour)) {
        score += 2;
      }
    }
  }
  if (step.repos !== undefined && scope.repos !== undefined) {
    const repoSet = new Set(step.repos);
    for (const repo of scope.repos) {
      if (repoSet.has(repo)) {
        score += 2;
      }
    }
  }
  if (step.relevanceText !== undefined && step.relevanceText.length > 0) {
    const haystack = reference.body.toLowerCase();
    const words = step.relevanceText
      .toLowerCase()
      .split(/\s+/u)
      .filter((word) => word.length > 2);
    for (const word of words) {
      if (haystack.includes(word)) {
        score += 1;
      }
    }
  }
  return score;
}

/** Active references rank by who confirmed them: human origin, then mixed, then machine. */
function humanConfirmationScore(reference: KnowledgeReference): number {
  if (reference.status !== 'active') {
    return 0;
  }
  switch (reference.origin) {
    case 'human':
      return 3;
    case 'mixed':
      return 2;
    case 'machine':
      return 1;
    default:
      return assertNever(reference.origin);
  }
}

/** Hiding matches the stable identity so a hidden reference stays hidden across revisions. */
function isHidden(reference: KnowledgeReference, hiddenIdentities: ReadonlySet<string>): boolean {
  return hiddenIdentities.has(referenceIdentity(reference.key));
}

/** Selects bag references for one step within the token budget. */
export function selectReferences(
  bag: KnowledgeBag,
  step: StepSelectionContext,
  options: SelectReferencesOptions = {},
): ReferenceSelection {
  const tokenBudget = options.tokenBudget ?? DEFAULT_BAG_TOKEN_BUDGET;
  const useCandidates = options.useCandidates === true;
  const hiddenIdentities = new Set((bag.hiddenKeys ?? []).map(referenceIdentity));

  const eligible = bag.references.filter((reference) => {
    if (!reference.agents.includes(bag.agentKey)) {
      return false;
    }
    if (reference.status === 'retired' || reference.status === 'stale') {
      return false;
    }
    if (isHidden(reference, hiddenIdentities)) {
      return false;
    }
    if (reference.status === 'candidate' && !useCandidates) {
      return false;
    }
    return scopeMatches(reference, step);
  });

  const ranked = eligible
    .map((reference) => ({
      reference,
      relevance: relevanceScore(reference, step),
      weight: reference.weight,
      confirmed: humanConfirmationScore(reference),
      revision: parseReferenceRevision(reference.key),
    }))
    .sort((left, right) => {
      if (left.relevance !== right.relevance) {
        return right.relevance - left.relevance;
      }
      if (left.weight !== right.weight) {
        return right.weight - left.weight;
      }
      if (left.confirmed !== right.confirmed) {
        return right.confirmed - left.confirmed;
      }
      if (left.revision !== right.revision) {
        return right.revision - left.revision;
      }
      return compareCodeUnits(left.reference.key, right.reference.key);
    });

  const included: SelectedReferenceEntry[] = [];
  const includedKeys = new Set<string>();
  let totalTokens = 0;

  const include = (reference: KnowledgeReference, tokens: number): void => {
    totalTokens += tokens;
    includedKeys.add(reference.key);
    included.push({
      key: reference.key,
      revision: parseReferenceRevision(reference.key),
      keyAtRevision: reference.key,
      ...(reference.status === 'candidate' ? { unconfirmed: true } : {}),
    });
  };

  const fillGreedy = (budget: number): void => {
    for (const entry of ranked) {
      if (includedKeys.has(entry.reference.key)) {
        continue;
      }
      const nextTokens = tokenCount(entry.reference);
      if (totalTokens + nextTokens > budget) {
        continue;
      }
      include(entry.reference, nextTokens);
    }
  };

  const exploration = options.exploration;
  if (exploration === undefined) {
    fillGreedy(tokenBudget);
  } else {
    const share =
      Number.isFinite(exploration.share) && exploration.share >= 0 && exploration.share <= 1
        ? exploration.share
        : 0;
    const slotTokens = Math.floor(tokenBudget * share);
    fillGreedy(tokenBudget - slotTokens);
    const pick = selectExplorationReference({
      candidates: ranked.map((entry) => ({
        refId: entry.reference.key,
        weight: entry.weight,
        n: exploration.outcomesByKey[entry.reference.key] ?? 0,
        tokens: tokenCount(entry.reference),
        relevant: true,
        confirmed: entry.reference.status === 'active',
      })),
      selectedIds: includedKeys,
      t: exploration.t,
      budgetTokens: tokenBudget,
      share,
      workItemId: exploration.workItemId,
      scopeLocked: exploration.scopeLocked,
      highRisk: exploration.highRisk,
    });
    const picked =
      pick === null ? undefined : ranked.find((entry) => entry.reference.key === pick.refId);
    if (picked !== undefined) {
      include(picked.reference, tokenCount(picked.reference));
    }
    fillGreedy(tokenBudget);
  }

  const snapshotPayload = included
    .map((entry) => ({ key: entry.key, revision: entry.revision }))
    .sort((left, right) => compareCodeUnits(left.key, right.key));

  return {
    included,
    bagSnapshotHash: hashPayload(snapshotPayload),
    totalTokens,
  };
}
