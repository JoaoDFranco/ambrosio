// SPDX-License-Identifier: Apache-2.0
// Definition-of-Ready validation predicates and report assembly.

import { hashPayload } from '@ambrosio/kernel';
import type { TicketSpec } from '@ambrosio/schemas';

import type { ResolvedFlavour } from './extend';
import { flavourId, sectionKey } from './flavour';
import { PLACEHOLDER_PATTERNS } from './writing-standard';

/** Default chosen: maximum acceptance criteria count before a split warning when the flavour omits a threshold. */
export const DEFAULT_MAX_ACCEPTANCE_CRITERIA = 8;

export const NON_IMPERATIVE_OPENERS: readonly string[] = [
  'a',
  'an',
  'the',
  'this',
  'that',
  'these',
  'those',
  'implementation',
  'support',
  'documentation',
  'investigation',
  'spike',
  'story',
  'task',
  'bug',
];

/** Imperative verbs that end in -ing or -ed but are not gerunds or past participles used as openers. */
export const IMPERATIVE_ING_ED_ALLOWLIST: readonly string[] = [
  'bring',
  'seed',
  'embed',
  'speed',
  'feed',
  'proceed',
  'exceed',
  'succeed',
  'shred',
  'need',
];

export type RuleId =
  | 'title-is-imperative'
  | 'acceptance-criteria-are-checklist'
  | 'one-testable-item-per-line'
  | 'has-out-of-scope'
  | 'has-estimate'
  | 'required-sections-present'
  | 'deliverables-include-written-summary'
  | 'no-placeholder-text'
  | 'ac-count-within-threshold'
  | 'unknown-rule';

export type ValidationSeverity = 'error' | 'warning' | 'info';

export type RuleResult = {
  readonly rule: string;
  readonly severity: ValidationSeverity;
  readonly passed: boolean;
  readonly message: string;
  readonly path: string;
  readonly suggestion?: string;
};

export type ValidationContext = {
  readonly estimate?: string;
  readonly projectUsesEstimates?: boolean;
  readonly touchesExistingBehaviour?: boolean;
  readonly changesUserVisibleBehaviour?: boolean;
  readonly touchesHotPath?: boolean;
  readonly changesDataSemantics?: boolean;
  readonly splitWhen?: Readonly<Record<string, boolean>>;
};

export type ValidationReport = {
  readonly flavour: string;
  readonly specHash: string;
  readonly results: readonly RuleResult[];
  readonly ready: boolean;
};

export type ValidationRule = {
  readonly run: (
    spec: TicketSpec,
    resolvedFlavour: ResolvedFlavour,
    context: ValidationContext,
  ) => RuleResult[];
};

const ALWAYS_ON_RULES: readonly RuleId[] = [
  'required-sections-present',
  'ac-count-within-threshold',
  'has-out-of-scope',
  'no-placeholder-text',
];

export const VALIDATION_RULES: Readonly<Record<string, ValidationRule>> = {
  'title-is-imperative': { run: runTitleIsImperative },
  'acceptance-criteria-are-checklist': { run: runAcceptanceCriteriaAreChecklist },
  'one-testable-item-per-line': { run: runOneTestableItemPerLine },
  'has-out-of-scope': { run: runHasOutOfScope },
  'has-estimate': { run: runHasEstimate },
  'required-sections-present': { run: runRequiredSectionsPresent },
  'deliverables-include-written-summary': { run: runDeliverablesIncludeWrittenSummary },
  'no-placeholder-text': { run: runNoPlaceholderText },
  'ac-count-within-threshold': { run: runAcCountWithinThreshold },
};

/** Runs flavour-listed and always-on Definition-of-Ready predicates. */
export function validateTicket(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): ValidationReport {
  const orderedRuleIds = buildRuleOrder(resolvedFlavour.spec.rules);
  const results: RuleResult[] = [];
  for (const ruleId of orderedRuleIds) {
    if (!Object.hasOwn(VALIDATION_RULES, ruleId)) {
      results.push({
        rule: 'unknown-rule',
        severity: 'error',
        passed: false,
        message: `unknown validation rule ${ruleId}`,
        path: 'flavour.rules',
      });
      continue;
    }
    const entry = VALIDATION_RULES[ruleId];
    if (entry === undefined) {
      results.push({
        rule: 'unknown-rule',
        severity: 'error',
        passed: false,
        message: `unknown validation rule ${ruleId}`,
        path: 'flavour.rules',
      });
      continue;
    }
    results.push(...collapseRuleResults(ruleId, entry.run(spec, resolvedFlavour, context)));
  }
  const ready = results.every((result) => result.passed || result.severity !== 'error');
  return {
    flavour: flavourId(resolvedFlavour.key, resolvedFlavour.version),
    specHash: hashPayload(spec),
    results,
    ready,
  };
}

function buildRuleOrder(flavourRules: readonly string[]): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const rule of flavourRules) {
    if (!seen.has(rule)) {
      seen.add(rule);
      ordered.push(rule);
    }
  }
  for (const rule of ALWAYS_ON_RULES) {
    if (!seen.has(rule)) {
      seen.add(rule);
      ordered.push(rule);
    }
  }
  return ordered;
}

function collapseRuleResults(ruleId: string, parts: RuleResult[]): RuleResult[] {
  if (parts.length === 0) {
    return [
      {
        rule: ruleId,
        severity: 'info',
        passed: true,
        message: `${ruleId} passed`,
        path: 'ticket',
      },
    ];
  }
  if (parts.length === 1) {
    const first = parts[0];
    if (first === undefined) {
      return [
        {
          rule: ruleId,
          severity: 'info',
          passed: true,
          message: `${ruleId} passed`,
          path: 'ticket',
        },
      ];
    }
    return [{ ...first, rule: ruleId }];
  }
  const passed = parts.every((part) => part.passed);
  const severity = worstSeverity(parts.map((part) => part.severity));
  const message = parts.map((part) => part.message).join('; ');
  const path = parts[0]?.path ?? 'ticket';
  const suggestion = parts.find((part) => part.suggestion !== undefined)?.suggestion;
  return [
    {
      rule: ruleId,
      severity,
      passed,
      message,
      path,
      ...(suggestion !== undefined ? { suggestion } : {}),
    },
  ];
}

function worstSeverity(severities: ValidationSeverity[]): ValidationSeverity {
  if (severities.includes('error')) {
    return 'error';
  }
  if (severities.includes('warning')) {
    return 'warning';
  }
  return 'info';
}

function runTitleIsImperative(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  void context;
  const titleConfig = resolvedFlavour.spec.title;
  const prefix = titleConfig.prefix ?? '';
  const maxLength = titleConfig.maxLength;
  const failures: RuleResult[] = [];
  if (prefix.length > 0 && !spec.title.startsWith(prefix)) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title must start with prefix ${prefix.trim()}`,
      path: 'title',
    });
  }
  if (maxLength !== undefined && spec.title.length > maxLength) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title exceeds maxLength ${String(maxLength)}`,
      path: 'title',
    });
  }
  const stripped =
    prefix.length > 0 && spec.title.startsWith(prefix)
      ? spec.title.slice(prefix.length)
      : spec.title;
  const trimmed = stripped.trim();
  if (trimmed.length === 0) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: 'title is empty after removing prefix',
      path: 'title',
    });
    return failures;
  }
  const firstWord = trimmed.split(/\s+/)[0] ?? '';
  const lower = firstWord.toLowerCase();
  if (lower.endsWith('ing') && lower.length > 4 && !IMPERATIVE_ING_ED_ALLOWLIST.includes(lower)) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title must be imperative; gerund opener ${firstWord} is not allowed`,
      path: 'title',
    });
  } else if (
    lower.endsWith('ed') &&
    lower.length > 3 &&
    !IMPERATIVE_ING_ED_ALLOWLIST.includes(lower)
  ) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title must be imperative; past-tense opener ${firstWord} is not allowed`,
      path: 'title',
    });
  } else if (/^(adds|fixes|updates|removes|deletes|creates|implements|changes)$/i.test(firstWord)) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title must be imperative; third-person opener ${firstWord} is not allowed`,
      path: 'title',
    });
  } else if (NON_IMPERATIVE_OPENERS.includes(lower)) {
    failures.push({
      rule: 'title-is-imperative',
      severity: 'error',
      passed: false,
      message: `title must be imperative; opener ${firstWord} is not allowed`,
      path: 'title',
    });
  }
  if (failures.length > 0) {
    return failures;
  }
  return [
    {
      rule: 'title-is-imperative',
      severity: 'info',
      passed: true,
      message: 'title is imperative',
      path: 'title',
    },
  ];
}

function flavourDeclaresAcceptanceCriteria(resolvedFlavour: ResolvedFlavour): boolean {
  return resolvedFlavour.spec.sections.some(
    (section) => 'key' in section && section.key === 'acceptance_criteria',
  );
}

type AcceptanceCriteriaRead =
  | { readonly ok: true; readonly items: ReadonlyArray<{ id: string; text: string }> }
  | { readonly ok: false; readonly message: string };

function readAcceptanceCriteria(spec: TicketSpec): AcceptanceCriteriaRead | undefined {
  const raw = readSectionRaw(spec, 'acceptance_criteria');
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const built: Array<{ id: string; text: string }> = [];
  for (const item of raw) {
    if (typeof item === 'object' && item !== null && 'text' in item) {
      const entry = item as { id?: string; text: string };
      built.push({ id: entry.id ?? '', text: entry.text });
    } else {
      return {
        ok: false,
        message: 'acceptance_criteria items must be objects with id and text',
      };
    }
  }
  return { ok: true, items: built };
}

function acceptanceCriteriaItems(
  read: AcceptanceCriteriaRead | undefined,
): ReadonlyArray<{ id: string; text: string }> {
  if (read === undefined || !read.ok) {
    return [];
  }
  return read.items;
}

function runAcceptanceCriteriaAreChecklist(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  void context;
  if (!flavourDeclaresAcceptanceCriteria(resolvedFlavour)) {
    return [
      {
        rule: 'acceptance-criteria-are-checklist',
        severity: 'info',
        passed: true,
        message: 'acceptance criteria section not declared for this flavour',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  const read = readAcceptanceCriteria(spec);
  if (read === undefined) {
    return [
      {
        rule: 'acceptance-criteria-are-checklist',
        severity: 'error',
        passed: false,
        message: 'acceptance_criteria must be a checklist',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  if (!read.ok) {
    return [
      {
        rule: 'acceptance-criteria-are-checklist',
        severity: 'error',
        passed: false,
        message: read.message,
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  const items = read.items;
  if (items.length === 0) {
    return [
      {
        rule: 'acceptance-criteria-are-checklist',
        severity: 'error',
        passed: false,
        message: 'acceptance_criteria must not be empty',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  const results: RuleResult[] = [];
  const seenIds = new Set<string>();
  const seenTexts = new Map<string, string>();
  for (const item of items) {
    if (item.text.trim().length === 0) {
      results.push({
        rule: 'acceptance-criteria-are-checklist',
        severity: 'error',
        passed: false,
        message: `acceptance criterion ${item.id || 'item'} must not be empty`,
        path: 'sections.acceptance_criteria',
      });
    }
    const normalized = item.text.trim().toLowerCase();
    if (normalized.length > 0) {
      const priorId = seenTexts.get(normalized);
      const itemLabel = item.id.length > 0 ? item.id : 'item';
      if (priorId !== undefined) {
        results.push({
          rule: 'acceptance-criteria-are-checklist',
          severity: 'error',
          passed: false,
          message: `duplicate acceptance criterion text between ${priorId} and ${itemLabel}`,
          path: 'sections.acceptance_criteria',
        });
      } else {
        seenTexts.set(normalized, itemLabel);
      }
    }
    if (item.id.length > 0 && seenIds.has(item.id)) {
      results.push({
        rule: 'acceptance-criteria-are-checklist',
        severity: 'error',
        passed: false,
        message: `duplicate acceptance criterion id ${item.id}`,
        path: 'sections.acceptance_criteria',
      });
    }
    if (item.id.length > 0) {
      seenIds.add(item.id);
    }
  }
  if (results.length === 0) {
    results.push({
      rule: 'acceptance-criteria-are-checklist',
      severity: 'info',
      passed: true,
      message: 'acceptance criteria checklist is valid',
      path: 'sections.acceptance_criteria',
    });
  }
  return results;
}

function runOneTestableItemPerLine(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  void context;
  if (!flavourDeclaresAcceptanceCriteria(resolvedFlavour)) {
    return [
      {
        rule: 'one-testable-item-per-line',
        severity: 'info',
        passed: true,
        message: 'acceptance criteria section not declared for this flavour',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  const read = readAcceptanceCriteria(spec);
  if (read === undefined) {
    return [
      {
        rule: 'one-testable-item-per-line',
        severity: 'error',
        passed: false,
        message: 'acceptance_criteria must be present',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  if (!read.ok) {
    return [
      {
        rule: 'one-testable-item-per-line',
        severity: 'error',
        passed: false,
        message: read.message,
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  const items = read.items;
  const results: RuleResult[] = [];
  for (const item of items) {
    if (item.text.includes('\n')) {
      results.push({
        rule: 'one-testable-item-per-line',
        severity: 'error',
        passed: false,
        message: `acceptance criterion ${item.id} must be a single line`,
        path: 'sections.acceptance_criteria',
      });
    }
  }
  if (results.length === 0) {
    results.push({
      rule: 'one-testable-item-per-line',
      severity: 'info',
      passed: true,
      message: 'each acceptance criterion is one testable line',
      path: 'sections.acceptance_criteria',
    });
  }
  return results;
}

function runHasOutOfScope(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  if (context.touchesExistingBehaviour !== true) {
    return [
      {
        rule: 'has-out-of-scope',
        severity: 'info',
        passed: true,
        message: 'existing behaviour is not touched',
        path: 'sections.out_of_scope',
      },
    ];
  }
  const outKey = resolveOutOfScopeKey(resolvedFlavour, spec);
  const outValue = outKey === undefined ? undefined : readSectionRaw(spec, outKey);
  const hasOutList = Array.isArray(outValue) && outValue.length > 0;
  const hasPreserve = textContainsPreserve(spec);
  if (hasOutList && hasPreserve) {
    return [
      {
        rule: 'has-out-of-scope',
        severity: 'info',
        passed: true,
        message: 'out-of-scope and preservation statements are present',
        path: outKey === undefined ? 'sections' : `sections.${outKey}`,
      },
    ];
  }
  const parts: string[] = [];
  if (!hasOutList) {
    parts.push('out-of-scope items are missing or empty');
  }
  if (!hasPreserve) {
    parts.push('no explicit Preserve statement');
  }
  return [
    {
      rule: 'has-out-of-scope',
      severity: 'error',
      passed: false,
      message: parts.join('; '),
      path: outKey === undefined ? 'sections.out_of_scope' : `sections.${outKey}`,
    },
  ];
}

function runHasEstimate(
  _spec: TicketSpec,
  _resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  void _spec;
  void _resolvedFlavour;
  if (context.projectUsesEstimates === false) {
    return [
      {
        rule: 'has-estimate',
        severity: 'info',
        passed: true,
        message: 'project does not use estimates',
        path: 'estimate',
      },
    ];
  }
  const estimate = context.estimate?.trim() ?? '';
  if (estimate.length === 0) {
    return [
      {
        rule: 'has-estimate',
        severity: 'error',
        passed: false,
        message: 'estimate is required',
        path: 'estimate',
      },
    ];
  }
  return [
    {
      rule: 'has-estimate',
      severity: 'info',
      passed: true,
      message: 'estimate is present',
      path: 'estimate',
    },
  ];
}

function runRequiredSectionsPresent(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  const results: RuleResult[] = [];
  for (const section of resolvedFlavour.spec.sections) {
    if ('id' in section && section.id === 'featureFlagPlan') {
      const when = evaluateRequiredWhen(section.requiredWhen, context, results);
      if (!when.ok) {
        continue;
      }
      if (!when.required) {
        continue;
      }
      const plan = readSectionRaw(spec, 'featureFlagPlan');
      if (plan === undefined || typeof plan !== 'object' || plan === null) {
        results.push({
          rule: 'required-sections-present',
          severity: 'error',
          passed: false,
          message: 'featureFlagPlan is required but missing',
          path: 'sections.featureFlagPlan',
        });
        continue;
      }
      const record = plan as Record<string, unknown>;
      for (const field of section.fields) {
        if (!fieldPresent(record[field])) {
          results.push({
            rule: 'required-sections-present',
            severity: 'error',
            passed: false,
            message: `featureFlagPlan field ${field} is required but missing`,
            path: `sections.featureFlagPlan.${field}`,
          });
        }
      }
      continue;
    }
    if ('required' in section && section.required) {
      const key = sectionKey(section);
      const value = readSectionRaw(spec, key);
      if (!fieldPresent(value)) {
        results.push({
          rule: 'required-sections-present',
          severity: 'error',
          passed: false,
          message: `required section ${key} is missing or empty`,
          path: `sections.${key}`,
        });
      }
      continue;
    }
    if ('requiredWhen' in section) {
      const when = evaluateRequiredWhen(section.requiredWhen, context, results);
      if (!when.ok) {
        continue;
      }
      if (!when.required) {
        continue;
      }
      const key = sectionKey(section);
      const value = readSectionRaw(spec, key);
      if (!fieldPresent(value)) {
        results.push({
          rule: 'required-sections-present',
          severity: 'error',
          passed: false,
          message: `conditionally required section ${key} is missing or empty`,
          path: `sections.${key}`,
        });
      }
    }
  }
  if (results.length === 0) {
    results.push({
      rule: 'required-sections-present',
      severity: 'info',
      passed: true,
      message: 'required sections are present',
      path: 'sections',
    });
  }
  return results;
}

function runDeliverablesIncludeWrittenSummary(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  _context: ValidationContext,
): RuleResult[] {
  void _context;
  const declaresDeliverables = resolvedFlavour.spec.sections.some(
    (section) => 'key' in section && section.key === 'deliverables',
  );
  if (!declaresDeliverables) {
    return [
      {
        rule: 'deliverables-include-written-summary',
        severity: 'info',
        passed: true,
        message: 'deliverables section not declared for this flavour',
        path: 'sections.deliverables',
      },
    ];
  }
  const raw = readSectionRaw(spec, 'deliverables');
  const lines = Array.isArray(raw) ? raw.map((line) => String(line)) : [];
  const hasSummary = lines.some((line) => /written summary/i.test(line));
  if (!hasSummary) {
    return [
      {
        rule: 'deliverables-include-written-summary',
        severity: 'error',
        passed: false,
        message: 'deliverables must mention a written summary',
        path: 'sections.deliverables',
      },
    ];
  }
  return [
    {
      rule: 'deliverables-include-written-summary',
      severity: 'info',
      passed: true,
      message: 'deliverables include a written summary',
      path: 'sections.deliverables',
    },
  ];
}

function runNoPlaceholderText(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  void resolvedFlavour;
  void context;
  const results: RuleResult[] = [];
  for (const [key, raw] of Object.entries(spec.sections)) {
    const texts = sectionTextLines(readRawValue(raw));
    for (const text of texts) {
      for (const pattern of PLACEHOLDER_PATTERNS) {
        if (pattern.test(text)) {
          results.push({
            rule: 'no-placeholder-text',
            severity: 'error',
            passed: false,
            message: `section ${key} contains placeholder text`,
            path: `sections.${key}`,
          });
          break;
        }
      }
    }
  }
  if (results.length === 0) {
    results.push({
      rule: 'no-placeholder-text',
      severity: 'info',
      passed: true,
      message: 'no placeholder text found',
      path: 'sections',
    });
  }
  return results;
}

function runAcCountWithinThreshold(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
  context: ValidationContext,
): RuleResult[] {
  const items = acceptanceCriteriaItems(readAcceptanceCriteria(spec));
  const max =
    resolvedFlavour.spec.granularity?.maxAcceptanceCriteria ?? DEFAULT_MAX_ACCEPTANCE_CRITERIA;
  const splitWhen = resolvedFlavour.spec.granularity?.splitWhen ?? [];
  const activeSplit = splitWhen.some((condition) => context.splitWhen?.[condition] === true);
  if (items.length <= max && !activeSplit) {
    return [
      {
        rule: 'ac-count-within-threshold',
        severity: 'info',
        passed: true,
        message: 'acceptance criteria count is within threshold',
        path: 'sections.acceptance_criteria',
      },
    ];
  }
  return [
    {
      rule: 'ac-count-within-threshold',
      severity: 'warning',
      passed: false,
      message: 'acceptance criteria count or scope suggests splitting the ticket',
      path: 'sections.acceptance_criteria',
      suggestion: 'split',
    },
  ];
}

function evaluateRequiredWhen(
  expression: string,
  context: ValidationContext,
  results: RuleResult[],
): { ok: boolean; required: boolean } {
  const parsed = parseRequiredWhen(expression, context);
  if (!parsed.ok) {
    results.push({
      rule: 'required-sections-present',
      severity: 'error',
      passed: false,
      message: parsed.message,
      path: 'flavour.sections.requiredWhen',
    });
    return { ok: false, required: false };
  }
  return { ok: true, required: parsed.value };
}

type RequiredWhenParse = { ok: true; value: boolean } | { ok: false; message: string };

function parseRequiredWhen(expression: string, context: ValidationContext): RequiredWhenParse {
  const tokens = expression
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return { ok: false, message: 'requiredWhen expression is empty' };
  }
  const parsed = parseOrExpression(tokens, 0, context);
  if (!parsed.ok) {
    return parsed;
  }
  if (parsed.next < tokens.length) {
    const trailing = tokens[parsed.next];
    return {
      ok: false,
      message: `unexpected token ${trailing ?? ''} in requiredWhen expression`,
    };
  }
  return { ok: true, value: parsed.value };
}

function parseOrExpression(
  tokens: readonly string[],
  index: number,
  context: ValidationContext,
): RequiredWhenParse & { next: number } {
  const left = parseAndExpression(tokens, index, context);
  if (!left.ok) {
    return left;
  }
  let cursor = left.next;
  let value = left.value;
  while (cursor < tokens.length && tokens[cursor] === '||') {
    const right = parseAndExpression(tokens, cursor + 1, context);
    if (!right.ok) {
      return right;
    }
    value = value || right.value;
    cursor = right.next;
  }
  return { ok: true, value, next: cursor };
}

function parseAndExpression(
  tokens: readonly string[],
  index: number,
  context: ValidationContext,
): RequiredWhenParse & { next: number } {
  const left = parseIdentifierToken(tokens, index, context);
  if (!left.ok) {
    return left;
  }
  let cursor = left.next;
  let value = left.value;
  while (cursor < tokens.length && tokens[cursor] === '&&') {
    const right = parseIdentifierToken(tokens, cursor + 1, context);
    if (!right.ok) {
      return right;
    }
    value = value && right.value;
    cursor = right.next;
  }
  return { ok: true, value, next: cursor };
}

function parseIdentifierToken(
  tokens: readonly string[],
  index: number,
  context: ValidationContext,
): RequiredWhenParse & { next: number } {
  if (index >= tokens.length) {
    return { ok: false, message: 'requiredWhen expression is incomplete', next: index };
  }
  const token = tokens[index];
  if (token === undefined) {
    return { ok: false, message: 'requiredWhen expression is incomplete', next: index };
  }
  if (token === '||' || token === '&&') {
    return { ok: false, message: 'requiredWhen expression is incomplete', next: index };
  }
  const mapping: Record<string, keyof ValidationContext> = {
    changesUserVisibleBehaviour: 'changesUserVisibleBehaviour',
    touchesHotPath: 'touchesHotPath',
    changesDataSemantics: 'changesDataSemantics',
  };
  if (!Object.hasOwn(mapping, token)) {
    return { ok: false, message: `unknown requiredWhen identifier ${token}`, next: index + 1 };
  }
  const field = mapping[token] as keyof ValidationContext;
  return { ok: true, value: context[field] === true, next: index + 1 };
}

function resolveOutOfScopeKey(
  resolvedFlavour: ResolvedFlavour,
  spec: TicketSpec,
): string | undefined {
  for (const candidate of ['out_of_scope', 'scope_out']) {
    if (
      resolvedFlavour.spec.sections.some((section) => 'key' in section && section.key === candidate)
    ) {
      return candidate;
    }
    if (candidate in spec.sections) {
      return candidate;
    }
  }
  return undefined;
}

function textContainsPreserve(spec: TicketSpec): boolean {
  for (const raw of Object.values(spec.sections)) {
    for (const line of sectionTextLines(readRawValue(raw))) {
      if (/\bPreserve\b/i.test(line)) {
        return true;
      }
    }
  }
  return false;
}

function readSectionRaw(spec: TicketSpec, key: string): unknown {
  if (!(key in spec.sections)) {
    return undefined;
  }
  return readRawValue(spec.sections[key]);
}

function readRawValue(raw: unknown): unknown {
  if (hasImportedSectionValue(raw)) {
    return raw.value;
  }
  return raw;
}

function hasImportedSectionValue(raw: unknown): raw is { value: unknown } {
  return typeof raw === 'object' && raw !== null && 'value' in raw;
}

function sectionTextLines(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        lines.push(item);
      } else if (typeof item === 'object' && item !== null && 'text' in item) {
        const text = (item as { text: unknown }).text;
        if (typeof text === 'string') {
          lines.push(text);
        }
      }
    }
    return lines;
  }
  if (typeof value === 'object') {
    return [JSON.stringify(value)];
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return [String(value)];
  }
  return [];
}

function fieldPresent(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return true;
}
