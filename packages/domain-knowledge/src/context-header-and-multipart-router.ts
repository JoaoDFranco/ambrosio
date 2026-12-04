// SPDX-License-Identifier: Apache-2.0
// Context headers for index text, compound-question routing and the context-pack cache key.

import { canonicalJson, sha256Hex } from '@ambrosio/kernel';

function escapeHeaderValue(value: string): string {
  return value.replace(/[\\|[\]]/g, (ch) => `\\${ch}`);
}

export function contextHeader(m: {
  readonly sourceTitle: string;
  readonly scope: string;
  readonly breadcrumb: readonly string[];
  readonly validFrom: string | null;
}): string {
  const path = m.breadcrumb.map(escapeHeaderValue).join(' > ');
  const valid = m.validFrom === null ? 'unknown' : escapeHeaderValue(m.validFrom);
  return `[Context Header: source=${escapeHeaderValue(m.sourceTitle)} | scope=${escapeHeaderValue(m.scope)} | path=${path} | valid=${valid}]`;
}

/** Text that is embedded and keyword-indexed; locator offsets always refer to the raw chunk. */
export function indexText(header: string, chunk: string): string {
  return `${header}\n${chunk}`;
}

export type QueryModality = 'hybrid_rag' | 'semantic_sql' | 'causal_cte';
export type RoutedClause = { readonly text: string; readonly modality: QueryModality };

export const MAX_QUERY_CLAUSES = 4;

const CLAUSE_SPLIT = /;|\?|\s+and also\s+|\s+then\s+/i;
const CAUSAL = /\b(why|caused?|precedent|impact|led to)\b/i;
const ANALYTIC = /\b(how many|count|sum|average|trend|table|column|grain)\b/i;

function modalityOf(text: string): QueryModality {
  if (CAUSAL.test(text)) {
    return 'causal_cte';
  }
  if (ANALYTIC.test(text)) {
    return 'semantic_sql';
  }
  return 'hybrid_rag';
}

/** Splits a compound question into at most four clauses and picks a retrieval mode for each. */
export function routeQuery(q: string): readonly RoutedClause[] {
  const parts = q
    .split(CLAUSE_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const clauses =
    parts.length > MAX_QUERY_CLAUSES
      ? [...parts.slice(0, MAX_QUERY_CLAUSES - 1), parts.slice(MAX_QUERY_CLAUSES - 1).join('; ')]
      : parts;
  return clauses.map((text) => ({ text, modality: modalityOf(text) }));
}

export type PackCacheKeyInput = {
  readonly queryHash: string;
  readonly workspaceId: string;
  readonly classificationCeiling: string;
  readonly changesetWatermark: string;
  readonly asOf: string | null;
  readonly visibilityEpoch: string;
};

/** Key for a compiled context pack; it never keys an answer. */
export function packCacheKey(k: PackCacheKeyInput): string {
  return sha256Hex(canonicalJson(k));
}
