// SPDX-License-Identifier: Apache-2.0
// Origin keys: every assertion traces to one origin, so copies, quotes and recaps of the same
// statement count once as evidence.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export const ORIGIN_OVERLAP_THRESHOLD = 0.8;
export const ORIGIN_SHINGLE_SIZE = 13;
export const ORIGIN_UNCERTAIN_FLAG = '[ORIGIN UNCERTAIN]';

export type OriginKeyInput = {
  readonly url?: string;
  readonly meetingId?: string;
  readonly contentHash: string;
};

const TRACKING_PARAMS: ReadonlySet<string> = new Set(['fbclid', 'gclid', 'ref']);
const TRACKING_PREFIXES = ['utm_', 'mc_'] as const;
const KEPT_FRAGMENT = /^#(L\d+(-L\d+)?|issuecomment-\d+|discussion_r\d+)$/;

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return TRACKING_PARAMS.has(lower) || TRACKING_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Canonical form of a web URL: no tracking, stable parameter order, only anchor fragments. */
export function normaliseOriginUrl(raw: string): Result<string, AppError> {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return err(appError('validation_failed', 'origin url is not a valid URL'));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return err(appError('validation_failed', 'origin url must use http or https'));
  }
  const kept: [string, string][] = [];
  for (const [name, value] of parsed.searchParams) {
    if (!isTrackingParam(name)) {
      kept.push([name, value]);
    }
  }
  kept.sort((a, b) => (a[0] === b[0] ? compareText(a[1], b[1]) : compareText(a[0], b[0])));
  const query = new URLSearchParams(kept).toString();
  const fragment = KEPT_FRAGMENT.test(parsed.hash) ? parsed.hash : '';
  return ok(
    `${parsed.protocol}//${parsed.host}${parsed.pathname}${query.length > 0 ? `?${query}` : ''}${fragment}`,
  );
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** URL first, then a meeting id, otherwise the content hash with an uncertainty flag. */
export function deriveOriginKey(input: OriginKeyInput): {
  readonly originKey: string;
  readonly flags: readonly string[];
} {
  if (input.url !== undefined) {
    const normalised = normaliseOriginUrl(input.url);
    if (normalised.ok) {
      return { originKey: `url:${normalised.value}`, flags: [] };
    }
  }
  if (input.meetingId !== undefined && input.meetingId.length > 0) {
    return { originKey: `meeting:${input.meetingId}`, flags: [] };
  }
  return { originKey: `src:${input.contentHash}`, flags: [ORIGIN_UNCERTAIN_FLAG] };
}

function words(text: string): readonly string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function shingles(tokens: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (let index = 0; index + ORIGIN_SHINGLE_SIZE <= tokens.length; index += 1) {
    out.add(tokens.slice(index, index + ORIGIN_SHINGLE_SIZE).join(' '));
  }
  return out;
}

function overlap(span: readonly string[], source: readonly string[]): number {
  if (span.length < ORIGIN_SHINGLE_SIZE || source.length < ORIGIN_SHINGLE_SIZE) {
    return span.length > 0 && span.join(' ') === source.join(' ') ? 1 : 0;
  }
  const a = shingles(span);
  const b = shingles(source);
  let shared = 0;
  for (const item of a) {
    if (b.has(item)) {
      shared += 1;
    }
  }
  const jaccard = shared / (a.size + b.size - shared);
  const containment = shared / Math.min(a.size, b.size);
  return Math.max(jaccard, containment);
}

/** A span that quotes a linked source inherits its key; novel spans keep the source's own key. */
export function assignSpanOrigins(input: {
  readonly ownKey: string;
  readonly spans: readonly string[];
  readonly linked: readonly { readonly originKey: string; readonly text: string }[];
}): readonly string[] {
  const linked = input.linked.map((entry) => ({
    originKey: entry.originKey,
    tokens: words(entry.text),
  }));
  return input.spans.map((span) => {
    const tokens = words(span);
    let best: { key: string; score: number } | null = null;
    for (const entry of linked) {
      const score = overlap(tokens, entry.tokens);
      if (score >= ORIGIN_OVERLAP_THRESHOLD && (best === null || score > best.score)) {
        best = { key: entry.originKey, score };
      }
    }
    return best === null ? input.ownKey : best.key;
  });
}
