// SPDX-License-Identifier: Apache-2.0
// Brain unit flavour validation and body checks against flavour schemas.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  MEMORY_TYPES as SCHEMA_MEMORY_TYPES,
  type MemoryType,
  type UnitFlavour,
  type UnitFlavourV2,
} from '@ambrosio/schemas';

import type { DokLevel } from './unit';
import { OUTCOME_CONTRACT_FIELDS } from './flavour-v2-rules.js';

export const MEMORY_TYPES = SCHEMA_MEMORY_TYPES;
export type { MemoryType };

/** Default chosen: reject body fields not declared in the flavour schema. */
export const ALLOW_UNDECLARED_FIELDS = false;

/** A flavour definition in either the V1 or the V2 shape. */
export type AnyUnitFlavour = UnitFlavour | UnitFlavourV2;

export const DEFAULT_HALF_LIFE_DAYS: Readonly<Record<string, number | null>> = {
  concept: 180,
  'product-behaviour': 180,
  'business-rule': 180,
  'metric-definition': 120,
  'data-asset': 120,
  'system-component': 90,
  'data-flow': 90,
  dependency: 90,
  'feature-flag': 60,
  'code-guide': 120,
  'code-map': 30,
  'how-to': 90,
  runbook: 90,
  'scope-description': 365,
  pitfall: 90,
  'query-example': 90,
  brainlift: 180,
  'policy-rule': 180,
  'point-of-view': 365,
  insight: 365,
  question: 365,
  finding: 365,
  'literature-note': 365,
  'meeting-note': null,
  discussion: null,
  conversation: null,
  'run-record': null,
  'pr-record': null,
  decision: null,
};

function flavourNameFromKey(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash >= 0 ? key.slice(slash + 1) : key;
}

/** Resolves half-life days from the definition, falling back to the catalogue defaults. */
export function flavourHalfLifeDays(flavour: AnyUnitFlavour): number | null {
  if (flavour.halfLifeDays !== null) {
    return flavour.halfLifeDays;
  }
  const name = flavourNameFromKey(flavour.key);
  const fallback = DEFAULT_HALF_LIFE_DAYS[name];
  return fallback === undefined ? null : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateAuthorityWeights(authority: UnitFlavour['authority']): boolean {
  const entries: readonly number[] = [
    authority.code,
    authority.tests,
    authority.doc,
    authority.meeting,
    authority.slack,
  ];
  return entries.every((weight) => weight >= 0 && weight <= 1);
}

function validateDokLevels(dok: readonly number[]): boolean {
  if (dok.length > 4) {
    return false;
  }
  const seen = new Set<number>();
  for (const level of dok) {
    if (level < 1 || level > 4 || seen.has(level)) {
      return false;
    }
    seen.add(level);
  }
  return true;
}

function assertMemoryType(value: MemoryType): void {
  switch (value) {
    case 'episodic':
    case 'semantic':
    case 'procedural':
    case 'normative':
    case 'meta':
      return;
    default:
      assertNever(value);
  }
}

const DATA_SEMANTICS_FIELDS: readonly string[] = [
  'unit',
  'timeGrain',
  'timeZone',
  'nullSemantics',
  'defaultFilters',
  'canonicalSource',
  'synonyms',
];

function validateV2Consistency(def: UnitFlavourV2): Result<UnitFlavourV2, AppError> {
  if (def.verificationMode === 'outcome' && !def.outcomeContractRequired) {
    return err(
      appError('validation_failed', 'an outcome flavour must require an outcome contract'),
    );
  }
  if (def.outcomeContractRequired) {
    const undeclared = OUTCOME_CONTRACT_FIELDS.filter((field) => !(field in def.schema.properties));
    if (undeclared.length > 0) {
      return err(
        appError(
          'validation_failed',
          `schema.properties must declare the outcome contract: ${undeclared.join(', ')}`,
        ),
      );
    }
  }
  for (const field of def.dataSemantics?.required ?? []) {
    if (!DATA_SEMANTICS_FIELDS.includes(field)) {
      return err(appError('validation_failed', `unknown data semantics field ${field}`));
    }
  }
  return ok(def);
}

/** Validates a brain unit flavour definition beyond structural schema checks. */
export function validateFlavourDefinition<T extends AnyUnitFlavour>(def: T): Result<T, AppError> {
  if (def.key.trim().length === 0) {
    return err(appError('validation_failed', 'flavour key must not be empty'));
  }
  if (!(MEMORY_TYPES as readonly string[]).includes(def.memoryType)) {
    return err(appError('validation_failed', 'memoryType is not a supported memory type'));
  }
  assertMemoryType(def.memoryType);
  if (!Array.isArray(def.schema.required) || def.schema.required.length === 0) {
    return err(appError('validation_failed', 'schema.required must list at least one field'));
  }
  if (!isRecord(def.schema.properties) || Object.keys(def.schema.properties).length === 0) {
    return err(appError('validation_failed', 'schema.properties must declare fields'));
  }
  if (def.verification.method.trim().length === 0) {
    return err(appError('validation_failed', 'verification method must not be empty'));
  }
  if (def.halfLifeDays !== null && (!Number.isInteger(def.halfLifeDays) || def.halfLifeDays < 1)) {
    return err(appError('validation_failed', 'halfLifeDays must be a positive integer or null'));
  }
  if ('authority' in def && !validateAuthorityWeights(def.authority)) {
    return err(appError('validation_failed', 'authority weights must be between 0 and 1'));
  }
  if (!validateDokLevels(def.dok)) {
    return err(appError('validation_failed', 'dok must be unique levels between 1 and 4'));
  }
  if (def.template.trim().length === 0) {
    return err(appError('validation_failed', 'template must not be empty'));
  }
  if ('verificationMode' in def) {
    const v2Check = validateV2Consistency(def);
    if (!v2Check.ok) {
      return v2Check;
    }
  }
  return ok(def);
}

type JsonSchemaProperty = {
  readonly type?: string;
  readonly enum?: readonly unknown[];
};

function matchesProperty(value: unknown, schema: JsonSchemaProperty): boolean {
  if (schema.enum !== undefined) {
    return schema.enum.some((allowed) => Object.is(allowed, value));
  }
  if (schema.type === 'string') {
    return typeof value === 'string';
  }
  if (schema.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (schema.type === 'boolean') {
    return typeof value === 'boolean';
  }
  if (schema.type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  return false;
}

/** Validates a unit body and dok level against a flavour schema. */
export function validateUnitBody(
  flavour: AnyUnitFlavour,
  body: Record<string, unknown>,
  dok: DokLevel | null,
): Result<Record<string, unknown>, AppError> {
  const paths: string[] = [];

  if (dok !== null && flavour.dok.length > 0 && !flavour.dok.includes(dok)) {
    paths.push('dok');
  }
  if (dok === null && flavour.dok.length > 0) {
    paths.push('dok');
  }

  for (const field of flavour.schema.required) {
    if (!(field in body)) {
      paths.push(field);
    }
  }

  for (const [field, value] of Object.entries(body)) {
    const propertySchema = flavour.schema.properties[field] as JsonSchemaProperty | undefined;
    if (propertySchema === undefined) {
      if (!ALLOW_UNDECLARED_FIELDS) {
        paths.push(field);
      }
      continue;
    }
    if (!matchesProperty(value, propertySchema)) {
      paths.push(field);
    }
  }

  if (paths.length > 0) {
    return err(appError('validation_failed', paths.join(', ')));
  }
  return ok(body);
}
