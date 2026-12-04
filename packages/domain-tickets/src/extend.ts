// SPDX-License-Identifier: Apache-2.0
// Flavour inheritance: resolve extends chains and merge declared overlays.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { TicketFlavour } from '@ambrosio/schemas';

import { normaliseFlavourKey, sectionKey, type FlavourRegistry } from './flavour';

export type ResolvedFlavour = {
  readonly key: string;
  readonly version: string;
  readonly description?: string;
  readonly extendsKey?: string;
  readonly resolutionChain: readonly string[];
  readonly spec: TicketFlavour['spec'];
};

const RULE_SECTION_REQUIREMENTS: Readonly<Record<string, readonly string[] | null>> = {
  'title-is-imperative': null,
  'acceptance-criteria-are-checklist': ['acceptance_criteria'],
  'one-testable-item-per-line': ['acceptance_criteria'],
  'deliverables-include-written-summary': ['deliverables'],
  'no-placeholder-text': null,
  'has-out-of-scope': ['out_of_scope', 'scope_out'],
  'has-estimate': null,
};

/** Resolves a flavour and its extends chain into a flattened configuration. */
export function resolveFlavour(
  registry: FlavourRegistry,
  key: string,
  version?: string,
): Result<ResolvedFlavour, AppError> {
  const keyResult = normaliseFlavourKey(key);
  if (!keyResult.ok) {
    return keyResult;
  }
  const resolvedKey = keyResult.value;
  const flavourResult =
    version === undefined ? registry.latest(resolvedKey) : registry.get(resolvedKey, version);
  if (!flavourResult.ok) {
    return flavourResult;
  }
  return resolveFlavourDocument(registry, flavourResult.value, []);
}

/** Returns section keys in the resolved flavour order. */
export function sectionOrder(resolved: ResolvedFlavour): readonly string[] {
  return resolved.spec.sections.map((section) => sectionKey(section));
}

function resolveFlavourDocument(
  registry: FlavourRegistry,
  flavour: TicketFlavour,
  chain: readonly string[],
): Result<ResolvedFlavour, AppError> {
  const currentKey = flavour.metadata.key;
  if (chain.includes(currentKey)) {
    const cycle = [...chain, currentKey].join('->');
    return err(appError('validation_failed', `extends cycle detected: ${cycle}`));
  }
  const nextChain = [...chain, currentKey];
  const extendsKey = flavour.metadata.extends;
  if (extendsKey === undefined) {
    return ok(finishResolved(flavour, nextChain));
  }
  const extendsResult = normaliseFlavourKey(extendsKey);
  if (!extendsResult.ok) {
    return extendsResult;
  }
  const parentKey = extendsResult.value;
  if (currentKey.startsWith('core/') && !parentKey.startsWith('core/')) {
    return err(appError('validation_failed', 'core flavours may not extend non-core flavours'));
  }
  const parentResult = registry.latest(parentKey);
  if (!parentResult.ok) {
    return err(appError('not_found', `base flavour ${parentKey} not found`));
  }
  const resolvedParent = resolveFlavourDocument(registry, parentResult.value, nextChain);
  if (!resolvedParent.ok) {
    return resolvedParent;
  }
  return ok(mergeResolved(resolvedParent.value, flavour, nextChain));
}

function finishResolved(flavour: TicketFlavour, chain: readonly string[]): ResolvedFlavour {
  return {
    key: flavour.metadata.key,
    version: flavour.metadata.version,
    ...(flavour.metadata.description !== undefined
      ? { description: flavour.metadata.description }
      : {}),
    resolutionChain: chain,
    spec: flavour.spec,
  };
}

function mergeResolved(
  base: ResolvedFlavour,
  child: TicketFlavour,
  chain: readonly string[],
): ResolvedFlavour {
  const sectionKeys = new Set(child.spec.sections.map((section) => sectionKey(section)));
  const mergedRules = mergeRules(base, child, sectionKeys);
  return {
    key: child.metadata.key,
    version: child.metadata.version,
    ...(child.metadata.description !== undefined
      ? { description: child.metadata.description }
      : {}),
    extendsKey: child.metadata.extends,
    resolutionChain: chain,
    spec: {
      target: mergeTarget(base.spec.target, child.spec.target),
      title: mergeTitle(base.spec.title, child.spec.title),
      sections: child.spec.sections.map((section) => ({ ...section })),
      rules: mergedRules,
      ...(mergeGranularity(base.spec.granularity, child.spec.granularity) !== undefined
        ? { granularity: mergeGranularity(base.spec.granularity, child.spec.granularity) }
        : base.spec.granularity !== undefined
          ? { granularity: { ...base.spec.granularity } }
          : {}),
      writer: mergeWriter(base.spec.writer, child.spec.writer),
      workflow: 'workflow' in child.spec ? child.spec.workflow : base.spec.workflow,
      ...(child.spec.policyBundles !== undefined
        ? { policyBundles: [...child.spec.policyBundles] }
        : base.spec.policyBundles !== undefined
          ? { policyBundles: [...base.spec.policyBundles] }
          : {}),
    },
  };
}

/** Child values win per key; required fields are the sorted union of both sides. */
export function mergeTarget(
  base: TicketFlavour['spec']['target'],
  child: TicketFlavour['spec']['target'],
): TicketFlavour['spec']['target'] {
  const requiredFields = [
    ...new Set([...(base.requiredFields ?? []), ...(child.requiredFields ?? [])]),
  ].sort();
  const merged = { ...base, ...child };
  if (base.requiredFields === undefined && child.requiredFields === undefined) {
    return merged;
  }
  return { ...merged, requiredFields };
}

function mergeTitle(
  base: TicketFlavour['spec']['title'],
  child: TicketFlavour['spec']['title'],
): TicketFlavour['spec']['title'] {
  return {
    ...base,
    ...child,
  };
}

function mergeGranularity(
  base: TicketFlavour['spec']['granularity'],
  child: TicketFlavour['spec']['granularity'],
): TicketFlavour['spec']['granularity'] {
  if (child === undefined) {
    return base === undefined ? undefined : { ...base };
  }
  return {
    ...(base ?? {}),
    ...child,
  };
}

function mergeWriter(
  base: TicketFlavour['spec']['writer'],
  child: TicketFlavour['spec']['writer'],
): TicketFlavour['spec']['writer'] {
  return {
    ...base,
    ...child,
  };
}

function mergeRules(
  base: ResolvedFlavour,
  child: TicketFlavour,
  sectionKeys: ReadonlySet<string>,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const rule of [...base.spec.rules, ...child.spec.rules]) {
    if (seen.has(rule)) {
      continue;
    }
    if (!isRuleApplicable(rule, sectionKeys)) {
      continue;
    }
    seen.add(rule);
    ordered.push(rule);
  }
  return ordered;
}

function isRuleApplicable(rule: string, sectionKeys: ReadonlySet<string>): boolean {
  const required = RULE_SECTION_REQUIREMENTS[rule];
  if (required === undefined) {
    return true;
  }
  if (required === null) {
    return true;
  }
  return required.some((section) => sectionKeys.has(section));
}
