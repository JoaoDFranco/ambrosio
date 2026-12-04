// SPDX-License-Identifier: Apache-2.0
// Policy bundle compilation and writer-reviewer parity checks.

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  validateById,
  type PolicyBundle as PolicyBundleType,
  type PolicyRule,
} from '@ambrosio/schemas';

/** Bundle definition referenced by project, repository or flavour keys. */
export type PolicyBundleDef = {
  readonly ruleIds: readonly string[];
  readonly brainlifts?: readonly string[];
  readonly conventions?: readonly string[];
};

/** Locked T1 principles chosen for the bundle; the same selection feeds writer and reviewer. */
export type LockedPrincipleSelection = {
  readonly included: readonly string[];
  readonly overflow: readonly string[];
  readonly ownerChoiceRequired: boolean;
};

export type PolicyBundleRepoInput = {
  readonly policyBundles?: readonly string[];
};

export type PolicyBundleFlavourInput = {
  readonly spec?: {
    readonly policyBundles?: readonly string[];
  };
};

export type PolicyBundleInput = {
  /** Bundle keys from the resolved project configuration. */
  readonly bundleKeys: readonly string[];
  readonly repo?: PolicyBundleRepoInput;
  readonly flavour?: PolicyBundleFlavourInput;
  readonly touchedPaths: readonly string[];
  readonly labels: readonly string[];
  readonly rules: readonly PolicyRule[];
  readonly bundleDefs: Readonly<Record<string, PolicyBundleDef>>;
  readonly brainlifts?: readonly string[];
  readonly conventions?: readonly string[];
  readonly lockedPrinciples?: LockedPrincipleSelection;
};

/** Predicates recognised besides diff.touches; unknown forms fail validation at compile time. */
export const APPLIES_WHEN_PREDICATES = [
  'always',
  'diff.addsFeatureFlag',
  'diff.addsTemporaryFlag',
  'diff.changesGatedBehaviour',
  'diff.touchesFlagRegistry',
] as const;

const APPLIES_WHEN_SET: ReadonlySet<string> = new Set(APPLIES_WHEN_PREDICATES);

const TOUCHES_PATTERN = /^diff\.touches\("([^"]*)"\)$/;

export type AppliesWhenContext = {
  readonly touchedPaths: readonly string[];
  readonly labels: readonly string[];
};

function normalisePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function expandBraceSegment(segment: string): readonly string[] {
  const braceStart = segment.indexOf('{');
  if (braceStart === -1) {
    return [segment];
  }
  const braceEnd = segment.indexOf('}', braceStart);
  if (braceEnd === -1) {
    return [segment];
  }
  const prefix = segment.slice(0, braceStart);
  const suffix = segment.slice(braceEnd + 1);
  const alternatives = segment.slice(braceStart + 1, braceEnd).split(',');
  const expanded: string[] = [];
  for (const alternative of alternatives) {
    expanded.push(...expandBraceSegment(`${prefix}${alternative}${suffix}`));
  }
  return expanded;
}

function globPatternToRegExp(pattern: string): RegExp {
  const expanded = expandBraceSegment(pattern);
  const regexParts = expanded.map((candidate) => {
    let regex = '^';
    for (let index = 0; index < candidate.length; index += 1) {
      const char = candidate[index];
      if (char === undefined) {
        break;
      }
      if (char === '*') {
        const next = candidate[index + 1];
        if (next === '*') {
          const after = candidate[index + 2];
          if (after === '/') {
            regex += '(?:.*/)?';
            index += 2;
          } else {
            regex += '.*';
            index += 1;
          }
        } else {
          regex += '[^/]*';
        }
        continue;
      }
      if (char === '?') {
        regex += '[^/]';
        continue;
      }
      regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    regex += '$';
    return regex;
  });
  return new RegExp(`(?:${regexParts.join('|')})`);
}

function pathMatchesGlob(pattern: string, path: string): boolean {
  const normalised = normalisePath(path);
  const expression = globPatternToRegExp(pattern);
  return expression.test(normalised);
}

function touchesAnyPath(pattern: string, touchedPaths: readonly string[]): boolean {
  for (const path of touchedPaths) {
    if (pathMatchesGlob(pattern, path)) {
      return true;
    }
  }
  return false;
}

function evaluateNamedPredicate(predicate: string, context: AppliesWhenContext): boolean {
  switch (predicate) {
    case 'always':
      return true;
    case 'diff.addsFeatureFlag':
      return context.labels.some((label) => label.toLowerCase().includes('feature-flag'));
    case 'diff.addsTemporaryFlag':
      return context.labels.some((label) => label.toLowerCase().includes('temporary-flag'));
    case 'diff.changesGatedBehaviour':
      return context.touchedPaths.length > 0;
    case 'diff.touchesFlagRegistry':
      return touchesAnyPath('**/FeatureFlag.scala', context.touchedPaths);
    default:
      return false;
  }
}

/** Evaluates a single appliesWhen expression against diff context. */
export function evaluateAppliesWhen(
  expression: string,
  context: AppliesWhenContext,
): Result<boolean, AppError> {
  const trimmed = expression.trim();
  const touchesMatch = TOUCHES_PATTERN.exec(trimmed);
  if (touchesMatch !== null) {
    const pattern = touchesMatch[1];
    if (pattern === undefined) {
      return err(appError('validation_failed', 'appliesWhen glob pattern is empty'));
    }
    return ok(touchesAnyPath(pattern, context.touchedPaths));
  }
  if (APPLIES_WHEN_SET.has(trimmed)) {
    return ok(evaluateNamedPredicate(trimmed, context));
  }
  return err(
    appError('validation_failed', 'Unknown appliesWhen predicate', { expression: trimmed }),
  );
}

function collectSelectedBundleKeys(input: PolicyBundleInput): readonly string[] {
  const keys = new Set<string>();
  for (const key of input.bundleKeys) {
    keys.add(key);
  }
  for (const key of input.repo?.policyBundles ?? []) {
    keys.add(key);
  }
  for (const key of input.flavour?.spec?.policyBundles ?? []) {
    keys.add(key);
  }
  return [...keys].sort();
}

function indexRules(rules: readonly PolicyRule[]): ReadonlyMap<string, PolicyRule> {
  const byId = new Map<string, PolicyRule>();
  for (const rule of rules) {
    byId.set(rule.id, rule);
  }
  return byId;
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

/** Compiles the effective policy bundle for a run from layered pack inputs. */
export function compilePolicyBundle(input: PolicyBundleInput): Result<PolicyBundleType, AppError> {
  const locked = input.lockedPrinciples;
  if (locked !== undefined && (locked.ownerChoiceRequired || locked.overflow.length > 0)) {
    return err(
      appError(
        'precondition_failed',
        'Locked principles exceed the T1 budget; the owner must choose which to keep',
        { overflow: Object.freeze([...locked.overflow].sort()) },
      ),
    );
  }
  const bundleKeys = collectSelectedBundleKeys(input);
  const rulesById = indexRules(input.rules);
  const candidateRuleIds = new Set<string>();
  const brainliftAccumulator: string[] = [];
  const conventionAccumulator: string[] = [];

  for (const key of bundleKeys) {
    const def = input.bundleDefs[key];
    if (def === undefined) {
      return err(appError('not_found', 'Policy bundle definition is not installed', { key }));
    }
    for (const ruleId of def.ruleIds) {
      if (!rulesById.has(ruleId)) {
        return err(
          appError('not_found', 'Policy rule is not installed', { ruleId, bundleKey: key }),
        );
      }
      candidateRuleIds.add(ruleId);
    }
    if (def.brainlifts !== undefined) {
      brainliftAccumulator.push(...def.brainlifts);
    }
    if (def.conventions !== undefined) {
      conventionAccumulator.push(...def.conventions);
    }
  }

  if (input.brainlifts !== undefined) {
    brainliftAccumulator.push(...input.brainlifts);
  }
  if (locked !== undefined) {
    brainliftAccumulator.push(...locked.included);
  }
  if (input.conventions !== undefined) {
    conventionAccumulator.push(...input.conventions);
  }

  const context: AppliesWhenContext = {
    touchedPaths: input.touchedPaths,
    labels: input.labels,
  };
  const includedRules: string[] = [];

  for (const ruleId of [...candidateRuleIds].sort()) {
    const rule = rulesById.get(ruleId);
    if (rule === undefined) {
      continue;
    }
    const evaluation = evaluateAppliesWhen(rule.appliesWhen, context);
    if (!evaluation.ok) {
      return err(
        appError('validation_failed', 'Policy rule appliesWhen is invalid', {
          ruleId,
          reason: evaluation.error.message,
        }),
      );
    }
    if (evaluation.value) {
      includedRules.push(ruleId);
    }
  }

  const body = {
    rules: uniqueSorted(includedRules),
    brainlifts: uniqueSorted(brainliftAccumulator),
    conventions: uniqueSorted(conventionAccumulator),
  };
  const bundleHash = hashPayload(body);
  const candidate = { bundleHash, ...body };
  const validated = validateById('ambrosio.policy-bundle@1', candidate);
  if (!validated.ok) {
    return validated;
  }
  return ok(validated.value as PolicyBundleType);
}

export type ParityInput = {
  readonly bundleHash?: string;
  readonly brainWatermark?: string | number;
  /** Locked T1 principle ids delivered to this role; both roles must receive the same set. */
  readonly lockedPrinciples?: readonly string[];
};

function sameSet(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((id) => rightSet.has(id));
}

/** Writer and reviewer must share the same bundle hash, brain watermark and locked T1 set. */
export function checkPolicyParity(
  writer: ParityInput,
  reviewer: ParityInput,
): Result<void, AppError> {
  const writerBundleHash = writer.bundleHash;
  const reviewerBundleHash = reviewer.bundleHash;
  const writerWatermark = writer.brainWatermark;
  const reviewerWatermark = reviewer.brainWatermark;

  if (
    writerBundleHash === undefined ||
    reviewerBundleHash === undefined ||
    writerWatermark === undefined ||
    reviewerWatermark === undefined
  ) {
    return err(
      appError('invariant_violated', 'Writer and reviewer policy parity inputs are incomplete', {
        writerBundleHash,
        reviewerBundleHash,
        writerWatermark,
        reviewerWatermark,
      }),
    );
  }

  if (
    writerBundleHash !== reviewerBundleHash ||
    String(writerWatermark) !== String(reviewerWatermark) ||
    !sameSet(writer.lockedPrinciples, reviewer.lockedPrinciples)
  ) {
    return err(
      appError('invariant_violated', 'Writer and reviewer policy parity mismatch', {
        writerBundleHash,
        reviewerBundleHash,
        writerWatermark,
        reviewerWatermark,
        writerLockedPrinciples: writer.lockedPrinciples,
        reviewerLockedPrinciples: reviewer.lockedPrinciples,
      }),
    );
  }

  return ok(undefined);
}
