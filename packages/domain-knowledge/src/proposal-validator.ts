// SPDX-License-Identifier: Apache-2.0
// Deterministic pre-review validation of a proposal: quotes, relations, schema, time, scope and classification.

import { sha256Hex } from '@ambrosio/kernel';
import type {
  DataSemantics,
  ProposalV2,
  ProposalValidation,
  TimePrecision,
  UnitFlavourV2,
} from '@ambrosio/schemas';

import { checkDataSemantics } from './data-semantics';
import { CLASSIFICATION_RANK, effectiveClassification } from './effective-classification';
import { expandPrecision, validateOutcomeContract } from './flavour-v2-rules';
import type { Classification } from './unit';

export type ValidationSpan = {
  readonly snapshotText: string;
  readonly locator: { readonly start: number; readonly end: number };
  readonly quote: string;
  readonly quoteSha256: string;
};

export type RelationTargetStatus =
  'accepted' | 'proposed' | 'deprecated' | 'rejected' | 'superseded' | 'disputed' | 'stale' | null;

export type ValidationInput = {
  readonly proposal: ProposalV2;
  readonly spans: readonly ValidationSpan[];
  readonly relationTargets: readonly {
    readonly unitKey: string;
    readonly status: RelationTargetStatus;
  }[];
  readonly flavour: UnitFlavourV2;
  readonly body: Readonly<Record<string, unknown>>;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly precision: TimePrecision | null;
  readonly unitKey: string;
  readonly allowedScopePrefixes: readonly string[];
  readonly classification: Classification;
  readonly evidenceClassifications: readonly Classification[];
};

export type ValidationError = { readonly check: string; readonly message: string };

export type ValidationReport = {
  readonly quoteHashOk: boolean;
  readonly relationsOk: boolean;
  readonly schemaOk: boolean;
  readonly timeOk: boolean;
  readonly scopeOk: boolean;
  readonly classificationOk: boolean;
  readonly errors: readonly ValidationError[];
};

const SEMANTICS_KEYS: readonly (keyof DataSemantics)[] = [
  'unit',
  'timeGrain',
  'timeZone',
  'nullSemantics',
  'defaultFilters',
  'canonicalSource',
  'synonyms',
];

function flavourName(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash >= 0 ? key.slice(slash + 1) : key;
}

function checkQuotes(spans: readonly ValidationSpan[]): readonly ValidationError[] {
  const errors: ValidationError[] = [];
  spans.forEach((span, index) => {
    const { start, end } = span.locator;
    if (span.snapshotText.slice(start, end) !== span.quote) {
      errors.push({
        check: 'quoteHash',
        message: `span ${index} quote does not match the snapshot at ${start}-${end}`,
      });
    } else if (sha256Hex(span.quote) !== span.quoteSha256) {
      errors.push({ check: 'quoteHash', message: `span ${index} quote hash does not match` });
    }
  });
  return errors;
}

function checkRelations(input: ValidationInput): readonly ValidationError[] {
  const errors: ValidationError[] = [];
  for (const target of input.relationTargets) {
    if (target.status === null) {
      errors.push({
        check: 'relations',
        message: `relation target ${target.unitKey} does not exist`,
      });
    } else if (target.status === 'deprecated' || target.status === 'rejected') {
      errors.push({
        check: 'relations',
        message: `relation target ${target.unitKey} is ${target.status}`,
      });
    }
  }
  return errors;
}

function checkSchema(input: ValidationInput): readonly ValidationError[] {
  const errors: ValidationError[] = [];
  const { flavour, body } = input;
  for (const field of flavour.schema.required) {
    if (!Object.hasOwn(body, field)) {
      errors.push({ check: 'schema', message: `required field ${field} is missing` });
    }
  }
  for (const field of Object.keys(body)) {
    if (!Object.hasOwn(flavour.schema.properties, field)) {
      errors.push({ check: 'schema', message: `field ${field} is not declared by the flavour` });
    }
  }
  const outcome = validateOutcomeContract(flavour, body, true);
  if (!outcome.ok) {
    errors.push({ check: 'schema', message: outcome.error.message });
  }
  const name = flavourName(flavour.key);
  if (name === 'metric-definition' || name === 'data-asset') {
    const semantics: Record<string, unknown> = {};
    for (const key of SEMANTICS_KEYS) {
      if (body[key] !== undefined) {
        semantics[key] = body[key];
      }
    }
    const result = checkDataSemantics({
      flavour: name,
      isNewRevision: true,
      semantics,
      isTimeSeries: body['isTimeSeries'] === true,
      referencedNullableColumns: [],
    });
    if (!result.ok) {
      errors.push({ check: 'schema', message: result.error.message });
    }
  }
  return errors;
}

function checkTime(input: ValidationInput): readonly ValidationError[] {
  const rule = input.flavour.timePrecisionRule;
  if (rule === 'required' && input.precision === null) {
    return [{ check: 'time', message: 'time precision is required for this flavour' }];
  }
  if (rule === 'unused' && input.precision !== null) {
    return [{ check: 'time', message: 'time precision must be absent for this flavour' }];
  }
  const precision = input.precision ?? 'instant';
  const from = input.validFrom === null ? null : expandPrecision(input.validFrom, precision);
  const to = input.validTo === null ? null : expandPrecision(input.validTo, precision);
  if (from !== null && !from.ok) {
    return [{ check: 'time', message: from.error.message }];
  }
  if (to !== null && !to.ok) {
    return [{ check: 'time', message: to.error.message }];
  }
  if (from !== null && to !== null && from.ok && to.ok) {
    if (from.value.start.getTime() > to.value.start.getTime()) {
      return [{ check: 'time', message: 'validFrom is after validTo' }];
    }
  }
  return [];
}

function checkScope(input: ValidationInput): readonly ValidationError[] {
  const inside = input.allowedScopePrefixes.some((prefix) => {
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    return base.length > 0 && (input.unitKey === base || input.unitKey.startsWith(`${base}/`));
  });
  return inside
    ? []
    : [{ check: 'scope', message: `unit key ${input.unitKey} is outside the allowed scopes` }];
}

function checkClassification(input: ValidationInput): readonly ValidationError[] {
  const required = effectiveClassification(
    'public',
    input.evidenceClassifications.map((classification) => ({ classification, withdrawn: false })),
  );
  if (CLASSIFICATION_RANK[input.classification] < CLASSIFICATION_RANK[required]) {
    return [
      {
        check: 'classification',
        message: `classification ${input.classification} is looser than its evidence (${required})`,
      },
    ];
  }
  return [];
}

/** Runs the five deterministic checks and reports each one; no check is skipped on earlier failure. */
export function validateProposal(input: ValidationInput): ValidationReport {
  const quote = checkQuotes(input.spans);
  const relations = checkRelations(input);
  const schema = checkSchema(input);
  const time = checkTime(input);
  const scope = checkScope(input);
  const classification = checkClassification(input);
  return {
    quoteHashOk: quote.length === 0,
    relationsOk: relations.length === 0,
    schemaOk: schema.length === 0,
    timeOk: time.length === 0,
    scopeOk: scope.length === 0,
    classificationOk: classification.length === 0,
    errors: [...quote, ...relations, ...schema, ...time, ...scope, ...classification],
  };
}

/** Folds the report into the stored proposal validation; relation and time failures count against the schema flag. */
export function toProposalValidation(r: ValidationReport): ProposalValidation {
  const flags: string[] = [];
  for (const error of r.errors) {
    if (!flags.includes(error.check)) {
      flags.push(error.check);
    }
  }
  return {
    schemaOk: r.schemaOk && r.relationsOk && r.timeOk,
    citationSpansOk: r.quoteHashOk,
    classificationOk: r.classificationOk,
    scopeOk: r.scopeOk,
    flags,
  };
}

export type RepairDecision =
  | { readonly kind: 'accept' }
  | { readonly kind: 'repair'; readonly errors: ValidationReport['errors'] }
  | { readonly kind: 'discard'; readonly reason: string };

/** Exactly one repair attempt is allowed; a second failure discards the proposal. */
export function decideAfterValidation(report: ValidationReport, attempt: 0 | 1): RepairDecision {
  if (report.errors.length === 0) {
    return { kind: 'accept' };
  }
  if (attempt === 0) {
    return { kind: 'repair', errors: report.errors };
  }
  const failed = [...new Set(report.errors.map((error) => error.check))];
  return { kind: 'discard', reason: `validation failed after repair: ${failed.join(', ')}` };
}
