// SPDX-License-Identifier: Apache-2.0
// Deterministic context pack assembly: policy and principles first, then scope descriptions,
// change lines, ranked units and a coverage check against the question's concepts.

import {
  appError,
  err,
  estimateTokens,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  MAX_CHANGE_LINES,
  type ContextItemV2,
  type ContextManifestV2,
  type ScoreTraceShape,
} from '@ambrosio/schemas';

import type { ScoreTrace } from './rrf-and-rerank-v2';
import type { ShapedQuery } from './query-shaper-v2';
import { selectT1ForBundle } from './three-tier-brainlifts';

export const COVERAGE_GAP_INSTRUCTION = 'Ask or state this gap; do not guess.';
export const CHANGED_SINCE_CHECK_FLAG = '[CHANGED SINCE CHECK]';
export { MAX_CHANGE_LINES as MAX_CHANGE_LINES_PER_PACK };
export const PACK_USE_DROP_THRESHOLD = 0.1;

export type ChangeRecord =
  | { readonly kind: 'accepted' | 'deprecated'; readonly key: string; readonly revision: number }
  | {
      readonly kind: 'superseded' | 'contradicted';
      readonly key: string;
      readonly revision: number;
      readonly otherKey: string;
      readonly otherRevision: number;
    };

export type PackUnit = {
  readonly ref: string;
  readonly tokens: number;
  readonly reason: string;
  readonly concepts: readonly string[];
  readonly flags: readonly string[];
  readonly scoreTrace?: ScoreTrace;
  readonly successor: { readonly key: string; readonly revision: number } | null;
  readonly originBrain: string | null;
};

export type CompileContextPackInput = {
  readonly stepId: string;
  readonly workItemId: string;
  readonly budgetTokens: number;
  readonly maxUnits: number;
  readonly coverageThreshold: number;
  readonly policyBundle: { readonly ref: string; readonly tokens: number };
  readonly t1: readonly { readonly ref: string; readonly tokens: number }[];
  readonly scopeDescriptions: readonly {
    readonly prefix: string;
    readonly ref: string;
    readonly tokens: number;
  }[];
  readonly coveredPrefixes: readonly string[];
  readonly changes: readonly ChangeRecord[];
  readonly units: readonly PackUnit[];
  readonly anchorMismatches: ReadonlySet<string>;
  readonly shaped: ShapedQuery;
  readonly watermark: number;
  readonly baseCommit: string | null;
  readonly brainsMounted: readonly string[];
  readonly restrictedExcluded?: number;
};

export type CompiledContextPack = {
  readonly manifest: ContextManifestV2;
  readonly questionUnits: readonly { readonly concept: string }[];
};

const KIND_ORDER: Readonly<Record<ChangeRecord['kind'], number>> = {
  accepted: 0,
  deprecated: 1,
  superseded: 2,
  contradicted: 3,
};

function verb(change: ChangeRecord): string {
  switch (change.kind) {
    case 'accepted':
    case 'deprecated':
      return change.kind;
    case 'superseded':
      return `superseded-by ${change.otherKey}@r${change.otherRevision}`;
    case 'contradicted':
      return `contradicted-by ${change.otherKey}@r${change.otherRevision}`;
    default: {
      const unreachable: never = change;
      return String(unreachable);
    }
  }
}

/** Renders at most ten `key@rN verb` lines, ordered by kind then key so every caller agrees. */
export function changeLines(changes: readonly ChangeRecord[]): readonly string[] {
  return [...changes]
    .sort(
      (a, b) =>
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
        a.revision - b.revision,
    )
    .slice(0, MAX_CHANGE_LINES)
    .map((change) => `${change.key}@r${change.revision} ${verb(change)}`);
}

/** Share of packed units that the answer actually cited. */
export function packUseRatio(citedKeys: readonly string[], packedKeys: readonly string[]): number {
  const packed = new Set(packedKeys);
  if (packed.size === 0) {
    return 0;
  }
  const cited = new Set(citedKeys);
  let hits = 0;
  for (const key of packed) {
    if (cited.has(key)) {
      hits += 1;
    }
  }
  return hits / packed.size;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** True when the median of the last seven daily medians fell more than 0.10 below the baseline. */
export function packUseAlert(last7DayMedians: readonly number[], baseline: number): boolean {
  if (last7DayMedians.length === 0) {
    return false;
  }
  return baseline - median(last7DayMedians) > PACK_USE_DROP_THRESHOLD + 1e-9;
}

function pathCovers(prefix: string, path: string): boolean {
  if (prefix === '' || path === prefix) {
    return true;
  }
  return path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
}

function mostSpecificScopes(
  input: CompileContextPackInput,
): CompileContextPackInput['scopeDescriptions'] {
  const chosen = new Map<string, CompileContextPackInput['scopeDescriptions'][number]>();
  for (const path of input.coveredPrefixes) {
    let best: CompileContextPackInput['scopeDescriptions'][number] | null = null;
    for (const description of input.scopeDescriptions) {
      if (!pathCovers(description.prefix, path)) {
        continue;
      }
      if (
        best === null ||
        description.prefix.length > best.prefix.length ||
        (description.prefix.length === best.prefix.length && description.ref < best.ref)
      ) {
        best = description;
      }
    }
    if (best !== null && !chosen.has(best.ref)) {
      chosen.set(best.ref, best);
    }
  }
  return [...chosen.values()];
}

function manifestTrace(trace: ScoreTrace): ScoreTraceShape {
  return {
    ranks: { ...trace.ranks },
    fusedScore: trace.fusedScore,
    rerankScore: trace.rerankScore,
    hopPath: [...trace.hopPath],
    filtersPassed: [...trace.filtersPassed],
    activityFactor: trace.activityFactor,
    anchoredCommitCount28d: trace.anchoredCommitCount28d,
    confidenceMethod: trace.confidenceMethod,
    calibrationVersion: trace.calibrationVersion,
    originBrain: trace.originBrain,
  };
}

function unitItem(unit: PackUnit, mismatched: boolean): ContextItemV2 {
  const flags = [...unit.flags];
  if (unit.originBrain !== null) {
    flags.push(`[BRAIN: ${unit.originBrain}]`);
  }
  if (mismatched) {
    flags.push(CHANGED_SINCE_CHECK_FLAG);
  }
  const reason =
    unit.successor === null
      ? unit.reason
      : `${unit.reason}; superseded-by ${unit.successor.key}@r${unit.successor.revision}`;
  return {
    type: 'unit',
    ref: unit.ref,
    reason,
    tokens: unit.tokens,
    flags: [...new Set(flags)],
    ...(unit.scoreTrace !== undefined ? { scoreTrace: manifestTrace(unit.scoreTrace) } : {}),
    ...(unit.originBrain !== null ? { originBrain: unit.originBrain } : {}),
  };
}

function validate(input: CompileContextPackInput): AppError | null {
  if (!Number.isInteger(input.budgetTokens) || input.budgetTokens < 0) {
    return appError('validation_failed', 'budgetTokens must be a non-negative integer');
  }
  if (!Number.isInteger(input.maxUnits) || input.maxUnits < 0) {
    return appError('validation_failed', 'maxUnits must be a non-negative integer');
  }
  if (!(input.coverageThreshold >= 0 && input.coverageThreshold <= 1)) {
    return appError('validation_failed', 'coverageThreshold must be between 0 and 1');
  }
  return null;
}

/**
 * Assembles the pack. Policy and principles are mandatory and never truncated; everything after
 * them is added in order while it fits. The manifest hash covers every other manifest field.
 */
export function compileContextPack(
  input: CompileContextPackInput,
): Result<CompiledContextPack, AppError> {
  const invalid = validate(input);
  if (invalid !== null) {
    return err(invalid);
  }
  const items: ContextItemV2[] = [
    {
      type: 'policy',
      ref: input.policyBundle.ref,
      reason: 'policy bundle',
      tokens: input.policyBundle.tokens,
      flags: [],
    },
  ];
  let used = input.policyBundle.tokens;

  const t1 = selectT1ForBundle(
    input.t1.map((principle, index) => ({
      id: principle.ref,
      tokens: principle.tokens,
      ownerRank: index,
    })),
  );
  const t1Tokens = new Map(input.t1.map((principle) => [principle.ref, principle.tokens]));
  for (const ref of t1.included) {
    const tokens = t1Tokens.get(ref) ?? 0;
    used += tokens;
    items.push({ type: 't1', ref, reason: 'principle', tokens, flags: [] });
  }
  if (used > input.budgetTokens) {
    return err(
      appError('budget_exceeded', 'policy bundle and principles exceed the context budget', {
        usedTokens: used,
        budgetTokens: input.budgetTokens,
      }),
    );
  }

  for (const scope of mostSpecificScopes(input)) {
    if (used + scope.tokens <= input.budgetTokens) {
      used += scope.tokens;
      items.push({
        type: 'scope',
        ref: scope.ref,
        reason: `scope description for ${scope.prefix}`,
        tokens: scope.tokens,
        flags: [],
      });
    }
  }

  const lines: string[] = [];
  for (const line of changeLines(input.changes)) {
    const cost = estimateTokens(line);
    if (used + cost > input.budgetTokens) {
      break;
    }
    used += cost;
    lines.push(line);
  }

  const matched = new Set<string>();
  let unitCount = 0;
  for (const unit of input.units) {
    if (unitCount >= input.maxUnits || used + unit.tokens > input.budgetTokens) {
      break;
    }
    used += unit.tokens;
    unitCount += 1;
    items.push(unitItem(unit, input.anchorMismatches.has(unit.ref)));
    for (const concept of unit.concepts) {
      matched.add(concept.toLowerCase());
    }
  }

  const concepts = input.shaped.concepts;
  const matchedConcepts = concepts.filter((concept) => matched.has(concept));
  const ratio = concepts.length === 0 ? 1 : matchedConcepts.length / concepts.length;
  const missingConcepts =
    ratio < input.coverageThreshold ? concepts.filter((concept) => !matched.has(concept)) : [];

  const body: Omit<ContextManifestV2, 'hash'> = {
    stepId: input.stepId,
    workItemId: input.workItemId,
    budgetTokens: input.budgetTokens,
    usedTokens: used,
    maxUnits: input.maxUnits,
    changesetWatermark: input.watermark,
    asOf: input.shaped.asOf.iso,
    baseCommit: input.baseCommit,
    federatedBrainsMounted: [...new Set(input.brainsMounted)].sort(),
    subQueries: [
      ...input.shaped.lex.map((text) => ({ kind: 'lex' as const, text })),
      ...input.shaped.vec.map((text) => ({ kind: 'vec' as const, text })),
    ],
    coverage: {
      ratio,
      matchedConcepts: [...matchedConcepts],
      missingConcepts,
      ...(missingConcepts.length > 0 ? { gapInstruction: COVERAGE_GAP_INSTRUCTION } : {}),
    },
    changesSinceLastRun: lines,
    items,
    exclusions: { restricted: input.restrictedExcluded ?? 0 },
  };
  return ok({
    manifest: { ...body, hash: hashPayload(body) },
    questionUnits: missingConcepts.map((concept) => ({ concept })),
  });
}
