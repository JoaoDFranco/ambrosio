// SPDX-License-Identifier: Apache-2.0
// Ten-point quality bar checks for knowledge units.

import { assertNever, type Iso8601 } from '@ambrosio/kernel';

import type { UnitFlavour } from '@ambrosio/schemas';

import type { KnowledgeUnit } from './unit';

export const QUALITY_RULES = [
  'atomic',
  'scoped',
  'sourced',
  'verifiable',
  'dated',
  'explained',
  'not_duplicated',
  'classified',
  'outsider_readable',
  'typed',
] as const;
export type QualityRule = (typeof QUALITY_RULES)[number];

export type QualitySeverity = 'error' | 'warning';

export type QualityIssue = {
  readonly rule: QualityRule;
  readonly severity: QualitySeverity;
  readonly message: string;
  readonly label?: string;
};

export type QualityReport = {
  readonly passed: boolean;
  readonly issues: readonly QualityIssue[];
};

export type QualityEvidence = {
  readonly sourceId: string;
};

export type QualityBarContext = {
  readonly statement: string;
  readonly rationale: string | null;
  readonly observedAt: Iso8601 | null;
  readonly evidence: readonly QualityEvidence[];
  readonly humanAuthorship: boolean;
  readonly duplicateMatch: { readonly unitKey: string } | null;
  readonly glossary: ReadonlySet<string>;
};

/** Default chosen: each unit should state one claim in a single sentence. */
export const ATOMIC_MAX_SENTENCES = 1;

/** Default chosen: ignore very short uppercase tokens when checking outsider readability. */
export const OUTSIDER_ACRONYM_MIN_LENGTH = 2;

function isScopeEmpty(unit: KnowledgeUnit): boolean {
  const scope = unit.scope;
  const paths = scope.paths ?? [];
  const services = scope.services ?? [];
  return (
    scope.domains.length === 0 &&
    scope.concepts.length === 0 &&
    scope.repos.length === 0 &&
    paths.length === 0 &&
    services.length === 0
  );
}

function countSentences(statement: string): number {
  const trimmed = statement.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const parts = trimmed.split(/[.!?]+/).filter((part) => part.trim().length > 0);
  return parts.length === 0 ? 1 : parts.length;
}

function findUnknownAcronyms(statement: string, glossary: ReadonlySet<string>): readonly string[] {
  const matches = statement.match(/\b[A-Z]{2,}\b/g) ?? [];
  const unknown: string[] = [];
  for (const token of matches) {
    if (token.length < OUTSIDER_ACRONYM_MIN_LENGTH) {
      continue;
    }
    if (!glossary.has(token)) {
      unknown.push(token);
    }
  }
  return unknown;
}

function pushIssue(
  issues: QualityIssue[],
  rule: QualityRule,
  severity: QualitySeverity,
  message: string,
  label?: string,
): void {
  assertQualitySeverity(severity);
  issues.push({ rule, severity, message, ...(label !== undefined ? { label } : {}) });
}

export function assertQualitySeverity(severity: QualitySeverity): void {
  switch (severity) {
    case 'error':
    case 'warning':
      return;
    default:
      assertNever(severity);
  }
}

/** Evaluates a knowledge unit against the ten-point quality bar. */
export function checkQualityBar(
  unit: KnowledgeUnit,
  flavour: UnitFlavour,
  context: QualityBarContext,
): QualityReport {
  const issues: QualityIssue[] = [];

  if (countSentences(context.statement) > ATOMIC_MAX_SENTENCES) {
    pushIssue(issues, 'atomic', 'warning', 'statement should express a single claim per unit');
  }

  if (isScopeEmpty(unit)) {
    pushIssue(issues, 'scoped', 'error', 'scope must name where the unit applies');
  }

  const hasEvidence = context.evidence.length > 0;
  if (!hasEvidence && !context.humanAuthorship) {
    pushIssue(issues, 'sourced', 'error', 'unit must cite evidence or human authorship');
  } else if (!hasEvidence && context.humanAuthorship) {
    pushIssue(
      issues,
      'sourced',
      'warning',
      'knowledge without evidence is an opinion and must be labelled as one',
      'opinion',
    );
  }

  if (flavour.verification.method.trim().length === 0) {
    pushIssue(issues, 'verifiable', 'error', 'flavour must declare how the unit can be verified');
  }

  if (context.observedAt === null) {
    pushIssue(issues, 'dated', 'error', 'unit must record when it was observed');
  }

  if (context.rationale === null || context.rationale.trim().length === 0) {
    pushIssue(issues, 'explained', 'error', 'unit must include rationale');
  }

  if (context.duplicateMatch !== null) {
    pushIssue(
      issues,
      'not_duplicated',
      'error',
      `link to related unit ${context.duplicateMatch.unitKey} instead of restating it`,
    );
  }

  if (unit.classification === 'restricted') {
    pushIssue(issues, 'classified', 'error', 'restricted classification is not allowed');
  }

  const unknownAcronyms = findUnknownAcronyms(context.statement, context.glossary);
  if (unknownAcronyms.length > 0) {
    pushIssue(
      issues,
      'outsider_readable',
      'warning',
      `explain acronyms for outsiders: ${unknownAcronyms.join(', ')}`,
    );
  }

  if (unit.flavour.trim().length === 0) {
    pushIssue(issues, 'typed', 'error', 'unit must declare a flavour');
  }
  if (unit.flavour !== 'question' && unit.dok === null) {
    pushIssue(issues, 'typed', 'error', 'unit must declare a depth level');
  }
  const passed = !issues.some((issue) => issue.severity === 'error');
  return { passed, issues };
}
