// SPDX-License-Identifier: Apache-2.0
// Query shaping without model calls, the typed hard-filter contract and the retrieval cache key.

import {
  appError,
  err,
  hashPayload,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { Classification, TimePrecision } from '@ambrosio/schemas';

import { CLASSIFICATION_RANK } from './effective-classification';
import { expandPrecision } from './flavour-v2-rules';
import type { UnitStatus } from './unit';

export const MAX_SUB_QUERIES = 4;

export const WITHDRAWN_SUPPORT_FLAG = '[UPSTREAM SUPPORT WITHDRAWN]' as const;

// Default chosen: a short fixed English list; words under three characters are dropped anyway.
export const STOP_WORDS: ReadonlySet<string> = new Set([
  'about',
  'after',
  'again',
  'all',
  'also',
  'and',
  'any',
  'are',
  'because',
  'been',
  'before',
  'being',
  'but',
  'can',
  'could',
  'did',
  'does',
  'doing',
  'down',
  'during',
  'each',
  'for',
  'from',
  'had',
  'has',
  'have',
  'her',
  'here',
  'him',
  'his',
  'how',
  'into',
  'its',
  'just',
  'may',
  'more',
  'most',
  'must',
  'not',
  'now',
  'off',
  'once',
  'only',
  'other',
  'our',
  'out',
  'over',
  'own',
  'same',
  'she',
  'should',
  'some',
  'such',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'too',
  'under',
  'until',
  'very',
  'was',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

export type ShapedQuery = {
  readonly cacheKey: string;
  readonly lex: readonly string[];
  readonly vec: readonly string[];
  readonly concepts: readonly string[];
  readonly asOf: {
    readonly iso: string;
    readonly precision: TimePrecision;
    readonly source: 'explicit' | 'base_commit' | 'clock';
  };
};

export type ShapeQueryInput = {
  readonly raw: string;
  readonly scopeTokens: readonly string[];
  readonly semantic: boolean;
  readonly baseCommitSha: string | null;
  readonly baseCommitAt: string | null;
  readonly now: string;
};

type ParsedAsOf = { readonly iso: string; readonly precision: TimePrecision };

const INSTANT_IN_TEXT =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?/;
const AS_OF_DAY = /\bas of (\d{4}-\d{2}-\d{2})(?![\dT-])/i;
const AS_OF_MONTH = /\bas of (\d{4}-\d{2})(?![\d-])/i;
const AS_OF_YEAR = /\bas of (\d{4})(?![\d-])/i;
const IN_YEAR = /\bin (\d{4})(?![\d-])/i;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HUMP = /[a-z0-9][A-Z]/;
const TOKEN = /[A-Za-z0-9_]+/g;

function startOf(value: string, precision: TimePrecision): ParsedAsOf | null {
  const range = expandPrecision(value, precision);
  if (!range.ok) {
    return null;
  }
  return { iso: range.value.start.toISOString(), precision };
}

/** Recognises an explicit time in the query; ranges are expanded by the hard filters later. */
export function parseAsOf(raw: string): ParsedAsOf | null {
  const instant = INSTANT_IN_TEXT.exec(raw);
  if (instant !== null) {
    const millis = Date.parse(instant[0]);
    if (!Number.isNaN(millis)) {
      return startOf(new Date(millis).toISOString(), 'instant');
    }
  }
  const day = AS_OF_DAY.exec(raw);
  if (day?.[1] !== undefined) {
    return startOf(day[1], 'day');
  }
  const month = AS_OF_MONTH.exec(raw);
  if (month?.[1] !== undefined) {
    return startOf(month[1], 'month');
  }
  const year = AS_OF_YEAR.exec(raw) ?? IN_YEAR.exec(raw);
  if (year?.[1] !== undefined) {
    return startOf(year[1], 'year');
  }
  return null;
}

function identifierParts(token: string): readonly string[] | null {
  if (!IDENTIFIER.test(token) || !(token.includes('_') || HUMP.test(token))) {
    return null;
  }
  return token
    .replace(/_+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/\s+/)
    .filter((part) => part.length > 0);
}

function dedupe(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function lexQueries(input: ShapeQueryInput, raw: string): readonly string[] {
  const split: string[] = [];
  for (const token of raw.match(TOKEN) ?? []) {
    const parts = identifierParts(token);
    if (parts !== null && parts.length > 1) {
      split.push(parts.join(' '));
    }
  }
  const scope = input.scopeTokens.map((token) => token.trim()).filter((token) => token.length > 0);
  return dedupe([raw, ...split, ...scope]).slice(0, MAX_SUB_QUERIES);
}

function extractConcepts(raw: string): readonly string[] {
  const concepts = new Set<string>();
  for (const token of raw.match(TOKEN) ?? []) {
    const parts = identifierParts(token);
    if (parts !== null) {
      for (const part of parts) {
        concepts.add(part);
      }
      continue;
    }
    const word = token.toLowerCase().replace(/^_+|_+$/g, '');
    if (word.length >= 3 && !/^\d+$/.test(word) && !STOP_WORDS.has(word)) {
      concepts.add(word);
    }
  }
  return [...concepts].sort();
}

function resolveAsOf(input: ShapeQueryInput): Result<ShapedQuery['asOf'], AppError> {
  const explicit = parseAsOf(input.raw);
  if (explicit !== null) {
    return ok({ ...explicit, source: 'explicit' });
  }
  if (input.baseCommitAt !== null) {
    const millis = Date.parse(input.baseCommitAt);
    if (Number.isNaN(millis)) {
      return err(appError('validation_failed', 'baseCommitAt is not a valid timestamp'));
    }
    return ok({ iso: new Date(millis).toISOString(), precision: 'instant', source: 'base_commit' });
  }
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) {
    return err(appError('validation_failed', 'now is not a valid timestamp'));
  }
  return ok({ iso: new Date(now).toISOString(), precision: 'instant', source: 'clock' });
}

/** Builds the lexical and vector sub-queries, concepts and `as_of` without calling a model. */
export function shapeQuery(input: ShapeQueryInput): Result<ShapedQuery, AppError> {
  const raw = input.raw.trim();
  if (raw.length === 0) {
    return err(appError('validation_failed', 'query must not be empty'));
  }
  const asOf = resolveAsOf(input);
  if (!asOf.ok) {
    return asOf;
  }
  return ok({
    cacheKey: sha256Hex(input.raw + (input.baseCommitSha ?? '')),
    lex: lexQueries(input, raw),
    vec: input.semantic ? [raw] : [],
    concepts: extractConcepts(raw),
    asOf: asOf.value,
  });
}

export type RetrievalCacheKeyInput = {
  readonly queryKey: string;
  readonly workspaceId: string;
  readonly classificationCeiling: Classification;
  readonly watermark: number;
  readonly epoch: number;
  readonly asOf: ShapedQuery['asOf'];
};

/**
 * The only retrieval cache key. The epoch changes on reclassification, withdrawal, purge and
 * narrowed access without moving the watermark, so a key built without it would serve stale packs.
 */
export function retrievalCacheKey(input: RetrievalCacheKeyInput): string {
  return hashPayload({
    queryKey: input.queryKey,
    workspaceId: input.workspaceId,
    classificationCeiling: input.classificationCeiling,
    watermark: input.watermark,
    epoch: input.epoch,
    asOf: input.asOf,
  });
}

export type HardFilterSpec = {
  readonly workspaceId: string;
  readonly brainScopes: readonly string[];
  readonly classificationCeiling: Classification;
  readonly requireAccepted: true;
  readonly excludeFlags: readonly ['[UPSTREAM SUPPORT WITHDRAWN]'];
  readonly watermark: number;
  readonly asOfStart: string;
  readonly asOfEnd: string;
};

export type BuildHardFiltersInput = {
  readonly workspaceId: string;
  readonly brainScopes: readonly string[];
  readonly classificationCeiling: Classification;
  readonly watermark: number;
  readonly asOf: { readonly iso: string; readonly precision: TimePrecision };
};

function truncateToPrecision(iso: string, precision: TimePrecision): string {
  switch (precision) {
    case 'year':
      return iso.slice(0, 4);
    case 'month':
      return iso.slice(0, 7);
    case 'day':
      return iso.slice(0, 10);
    case 'instant':
      return iso;
    default: {
      const unreachable: never = precision;
      return String(unreachable);
    }
  }
}

/** Builds the filter spec every candidate query, graph neighbour and in-memory check must honour. */
export function buildHardFilters(input: BuildHardFiltersInput): HardFilterSpec {
  const range = expandPrecision(
    truncateToPrecision(input.asOf.iso, input.asOf.precision),
    input.asOf.precision,
  );
  const fallbackMillis = Date.parse(input.asOf.iso);
  const fallback = Number.isNaN(fallbackMillis) ? new Date(0) : new Date(fallbackMillis);
  const start = range.ok ? range.value.start : fallback;
  const end = range.ok ? range.value.end : fallback;
  return {
    workspaceId: input.workspaceId,
    brainScopes: [...input.brainScopes],
    classificationCeiling: input.classificationCeiling,
    requireAccepted: true,
    excludeFlags: [WITHDRAWN_SUPPORT_FLAG],
    watermark: input.watermark,
    asOfStart: start.toISOString(),
    asOfEnd: end.toISOString(),
  };
}

export type FilterableTime = {
  readonly value: string;
  readonly precision: TimePrecision;
};

export type FilterableUnit = {
  readonly id: string;
  readonly workspaceId: string;
  readonly brainScope: string;
  readonly effectiveClassification: Classification;
  readonly status: UnitStatus;
  readonly flags: readonly string[];
  readonly changeset: { readonly published: boolean; readonly watermark: number } | null;
  readonly validFrom: FilterableTime | null;
  readonly validTo: FilterableTime | null;
};

function boundary(time: FilterableTime, edge: 'start' | 'end'): number | null {
  const range = expandPrecision(time.value, time.precision);
  if (!range.ok) {
    return null;
  }
  return (edge === 'start' ? range.value.start : range.value.end).getTime();
}

function validAt(unit: FilterableUnit, spec: HardFilterSpec): boolean {
  const asOfStart = Date.parse(spec.asOfStart);
  const asOfEnd = Date.parse(spec.asOfEnd);
  if (unit.validFrom !== null) {
    const from = boundary(unit.validFrom, 'start');
    if (from === null || from > asOfEnd) {
      return false;
    }
  }
  if (unit.validTo !== null) {
    // A coarse end date means valid through that whole period, so the period's end is exclusive.
    const to = boundary(unit.validTo, 'end');
    if (to === null || asOfStart >= to) {
      return false;
    }
  }
  return true;
}

/**
 * Applies every hard filter. Confidence band and staleness are ranking signals and never block.
 * An unreadable validity bound fails closed.
 */
export function passesHardFilters(unit: FilterableUnit, spec: HardFilterSpec): boolean {
  if (unit.workspaceId !== spec.workspaceId && !spec.brainScopes.includes(unit.brainScope)) {
    return false;
  }
  const unitRank =
    CLASSIFICATION_RANK[unit.effectiveClassification] ?? CLASSIFICATION_RANK.restricted;
  const ceilingRank =
    CLASSIFICATION_RANK[spec.classificationCeiling] ?? CLASSIFICATION_RANK.restricted;
  if (unitRank > ceilingRank) {
    return false;
  }
  if (unit.status !== 'accepted') {
    return false;
  }
  if (spec.excludeFlags.some((flag) => unit.flags.includes(flag))) {
    return false;
  }
  if (
    unit.changeset !== null &&
    (!unit.changeset.published || unit.changeset.watermark > spec.watermark)
  ) {
    return false;
  }
  return validAt(unit, spec);
}
