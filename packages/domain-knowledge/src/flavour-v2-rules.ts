// SPDX-License-Identifier: Apache-2.0
// Flavour v2 rule table, V1 upgrade, time-precision expansion and outcome contract completeness.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type {
  OrderingField,
  TimePrecision,
  TimePrecisionRule,
  UnitFlavour,
  UnitFlavourV2,
  VerificationMode,
} from '@ambrosio/schemas';

export type FlavourRule = {
  readonly mode: VerificationMode;
  readonly ordering: OrderingField;
  readonly secondaryOrdering?: OrderingField;
  readonly precision: TimePrecisionRule;
  readonly outcome: boolean;
};

function rule(
  mode: VerificationMode,
  ordering: OrderingField,
  precision: TimePrecisionRule,
  outcome = false,
  secondaryOrdering?: OrderingField,
): FlavourRule {
  return {
    mode,
    ordering,
    precision,
    outcome,
    ...(secondaryOrdering !== undefined ? { secondaryOrdering } : {}),
  };
}

export const FLAVOUR_V2_TABLE: Readonly<Record<string, FlavourRule>> = Object.freeze({
  'meeting-note': rule('truth', 'none', 'required'),
  discussion: rule('truth', 'none', 'default-instant'),
  conversation: rule('truth', 'none', 'default-instant'),
  'run-record': rule('truth', 'none', 'default-instant'),
  'pr-record': rule('truth', 'none', 'default-instant'),
  concept: rule('truth', 'none', 'default-instant'),
  'product-behaviour': rule('truth', 'none', 'required'),
  'business-rule': rule('truth', 'none', 'required'),
  'metric-definition': rule('truth', 'schema-version', 'required'),
  'data-asset': rule('truth', 'schema-version', 'required'),
  'system-component': rule('truth', 'commit-sha', 'default-instant'),
  'data-flow': rule('truth', 'commit-sha', 'default-instant'),
  dependency: rule('truth', 'commit-sha', 'required', false, 'deployment'),
  'feature-flag': rule('truth', 'commit-sha', 'required'),
  decision: rule('truth', 'decision-date', 'required'),
  'code-guide': rule('truth', 'commit-sha', 'default-instant'),
  'code-map': rule('truth', 'commit-sha', 'default-instant'),
  'how-to': rule('outcome', 'commit-sha', 'default-instant', true),
  runbook: rule('outcome', 'commit-sha', 'default-instant', true),
  pitfall: rule('outcome', 'commit-sha', 'default-instant', true),
  'query-example': rule('outcome', 'schema-version', 'default-instant', true),
  brainlift: rule('owner', 'none', 'unused'),
  'policy-rule': rule('owner', 'none', 'unused'),
  'point-of-view': rule('owner', 'none', 'unused'),
  insight: rule('owner', 'none', 'unused'),
  question: rule('truth', 'none', 'default-instant'),
  'literature-note': rule('truth', 'none', 'default-instant'),
  'scope-description': rule('truth', 'none', 'default-instant'),
  finding: rule('truth', 'none', 'required'),
});

function flavourName(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash >= 0 ? key.slice(slash + 1) : key;
}

/** Looks up the v2 rule for a flavour key, with or without its namespace prefix. */
export function flavourRule(key: string): Result<FlavourRule, AppError> {
  const found = FLAVOUR_V2_TABLE[flavourName(key)];
  if (found === undefined) {
    return err(appError('not_found', `no v2 flavour rule for ${key}`));
  }
  return ok(found);
}

const DATA_SEMANTICS_REQUIRED: Readonly<Record<string, readonly string[]>> = {
  'metric-definition': ['unit', 'timeGrain', 'timeZone', 'defaultFilters', 'canonicalSource'],
  'data-asset': ['canonicalSource'],
};

/** Default chosen: a flavour without a table row is a truth flavour with no ordering. */
const FALLBACK_RULE: FlavourRule = rule('truth', 'none', 'default-instant');

/** Upgrades a V1 flavour: drops the authority weights and adds the v2 rule fields. */
export function upgradeFlavourV1(v1: UnitFlavour): UnitFlavourV2 {
  const name = flavourName(v1.key);
  const row = FLAVOUR_V2_TABLE[name] ?? FALLBACK_RULE;
  const required = DATA_SEMANTICS_REQUIRED[name];
  return {
    key: v1.key,
    memoryType: v1.memoryType,
    schema: v1.schema,
    verification: v1.verification,
    halfLifeDays: v1.halfLifeDays,
    dok: v1.dok,
    template: v1.template,
    extractors: v1.extractors,
    ...(v1.curationReviewDays !== undefined ? { curationReviewDays: v1.curationReviewDays } : {}),
    ...(v1.requiresHumanAuthorship !== undefined
      ? { requiresHumanAuthorship: v1.requiresHumanAuthorship }
      : {}),
    verificationMode: row.mode,
    ordering: row.ordering,
    timePrecisionRule: row.precision,
    outcomeContractRequired: row.outcome,
    ...(required !== undefined ? { dataSemantics: { required: [...required] } } : {}),
    ...(name === 'scope-description' ? { prefixRule: 'most-specific-wins' as const } : {}),
  };
}

export type PrecisionRange = { readonly start: Date; readonly end: Date };

const YEAR_PATTERN = /^(\d{4})$/;
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function malformed(value: string, precision: TimePrecision): Result<PrecisionRange, AppError> {
  return err(appError('validation_failed', `${value} is not a valid ${precision} value`));
}

function utc(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}

function toInt(text: string | undefined): number {
  return Number.parseInt(text ?? '', 10);
}

/** Expands a coarse time value into the half-open UTC range `[start, end)` it covers. */
export function expandPrecision(
  value: string,
  precision: TimePrecision,
): Result<PrecisionRange, AppError> {
  switch (precision) {
    case 'year': {
      const match = YEAR_PATTERN.exec(value);
      if (match === null) {
        return malformed(value, precision);
      }
      const year = toInt(match[1]);
      return ok({ start: utc(year, 0, 1), end: utc(year + 1, 0, 1) });
    }
    case 'month': {
      const match = MONTH_PATTERN.exec(value);
      const year = toInt(match?.[1]);
      const month = toInt(match?.[2]);
      if (match === null || month < 1 || month > 12) {
        return malformed(value, precision);
      }
      return ok({ start: utc(year, month - 1, 1), end: utc(year, month, 1) });
    }
    case 'day': {
      const match = DAY_PATTERN.exec(value);
      if (match === null) {
        return malformed(value, precision);
      }
      const year = toInt(match[1]);
      const month = toInt(match[2]);
      const day = toInt(match[3]);
      const start = utc(year, month - 1, day);
      if (month < 1 || month > 12 || start.getUTCMonth() !== month - 1) {
        return malformed(value, precision);
      }
      return ok({ start, end: utc(year, month - 1, day + 1) });
    }
    case 'instant': {
      const millis = INSTANT_PATTERN.test(value) ? Date.parse(value) : Number.NaN;
      if (Number.isNaN(millis)) {
        return malformed(value, precision);
      }
      return ok({ start: new Date(millis), end: new Date(millis + 1) });
    }
    default: {
      const unreachable: never = precision;
      return malformed(String(unreachable), 'instant');
    }
  }
}

export const NO_FAILURE_CONDITION_FLAG = '[NO FAILURE CONDITION]';

export const OUTCOME_CONTRACT_FIELDS = [
  'preconditions',
  'expectedObservation',
  'failureCondition',
] as const;

export type OutcomeCompleteness = {
  readonly flags: readonly string[];
  readonly completionProposal: {
    readonly riskClass: 'B';
    readonly missing: readonly string[];
  } | null;
};

function missingContractFields(body: Readonly<Record<string, unknown>>): readonly string[] {
  return OUTCOME_CONTRACT_FIELDS.filter((field) => {
    const value = body[field];
    return typeof value !== 'string' || value.trim().length === 0;
  });
}

/** Flags a legacy outcome revision that lacks contract fields and proposes a Class B completion. */
export function outcomeCompleteness(
  flavour: Pick<UnitFlavourV2, 'outcomeContractRequired'>,
  body: Readonly<Record<string, unknown>>,
): OutcomeCompleteness {
  if (!flavour.outcomeContractRequired) {
    return { flags: [], completionProposal: null };
  }
  const missing = missingContractFields(body);
  if (missing.length === 0) {
    return { flags: [], completionProposal: null };
  }
  return {
    flags: [NO_FAILURE_CONDITION_FLAG],
    completionProposal: { riskClass: 'B', missing },
  };
}

/** A new outcome revision must carry the whole contract; legacy revisions are only flagged. */
export function validateOutcomeContract(
  flavour: Pick<UnitFlavourV2, 'outcomeContractRequired'>,
  body: Readonly<Record<string, unknown>>,
  isNewRevision: boolean,
): Result<void, AppError> {
  if (!flavour.outcomeContractRequired || !isNewRevision) {
    return ok(undefined);
  }
  const missing = missingContractFields(body);
  if (missing.length === 0) {
    return ok(undefined);
  }
  return err(
    appError('validation_failed', `outcome contract is incomplete: ${missing.join(', ')}`, {
      missing,
    }),
  );
}
