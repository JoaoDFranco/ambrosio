// SPDX-License-Identifier: Apache-2.0
// Secret and PII redaction for exports, outbox preview and hooks.

import { SECRET_PATTERNS, redactionMarker, type SecretPattern } from '@ambrosio/kernel';

export { SECRET_PATTERNS, redactionMarker };
export type { SecretPattern };

export interface RedactionPattern {
  readonly kind: 'secret' | 'pii' | 'customerId';
  readonly label: string;
  readonly regex: RegExp;
}

/** Default PII detectors; organisation packs add customer identifiers via extra patterns. */
export const PII_PATTERNS: readonly RedactionPattern[] = [
  {
    kind: 'pii',
    label: 'email',
    regex:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g,
  },
  {
    kind: 'pii',
    label: 'phone',
    regex:
      /(?<![0-9A-Za-z])(?:\+[0-9][0-9 ().-]{5,18}[0-9]|\([0-9]{3}\)[0-9 ().-]{3,12}[0-9])(?![0-9A-Za-z])/g,
  },
] as const;

export interface ScanCounts {
  readonly secrets: number;
  readonly pii: number;
  readonly customerIds: number;
}

export interface RedactionSpan {
  readonly kind: RedactionPattern['kind'];
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

export interface RedactOptions {
  readonly extraPatterns?: readonly RedactionPattern[];
}

export interface RedactResult {
  readonly text: string;
  readonly counts: ScanCounts;
  readonly spans: readonly RedactionSpan[];
}

interface InternalSpan {
  readonly kind: RedactionPattern['kind'];
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

function secretPatternsAsRedaction(): readonly RedactionPattern[] {
  return SECRET_PATTERNS.map((pattern) => ({
    kind: 'secret' as const,
    label: pattern.label,
    regex: pattern.regex,
  }));
}

function allPatterns(options: RedactOptions | undefined): readonly RedactionPattern[] {
  return [...secretPatternsAsRedaction(), ...PII_PATTERNS, ...(options?.extraPatterns ?? [])];
}

function forcedGlobalFlags(flags: string): string {
  const withoutSticky = flags.replace(/y/g, '');
  return withoutSticky.includes('g') ? withoutSticky : `${withoutSticky}g`;
}

function collectSpans(text: string, patterns: readonly RedactionPattern[]): InternalSpan[] {
  const spans: InternalSpan[] = [];
  for (const pattern of patterns) {
    const regex = new RegExp(pattern.regex.source, forcedGlobalFlags(pattern.regex.flags));
    let match = regex.exec(text);
    while (match !== null) {
      const value = match[0];
      const start = match.index;
      const end = start + value.length;
      spans.push({ kind: pattern.kind, label: pattern.label, start, end });
      if (value.length === 0) {
        regex.lastIndex += 1;
      }
      match = regex.exec(text);
    }
  }
  spans.sort((left, right) =>
    left.start !== right.start ? left.start - right.start : left.end - right.end,
  );
  return mergeSpans(spans);
}

function mergeSpans(spans: readonly InternalSpan[]): InternalSpan[] {
  if (spans.length === 0) {
    return [];
  }
  const first = spans[0];
  if (first === undefined) {
    return [];
  }
  const merged: InternalSpan[] = [{ ...first }];
  for (let index = 1; index < spans.length; index += 1) {
    const current = spans[index];
    const last = merged[merged.length - 1];
    if (current === undefined || last === undefined) {
      continue;
    }
    if (current.start <= last.end) {
      if (current.end > last.end) {
        merged[merged.length - 1] = {
          kind: last.kind,
          label: last.label,
          start: last.start,
          end: current.end,
        };
      }
      continue;
    }
    merged.push({ ...current });
  }
  return merged;
}

function countsFromSpans(spans: readonly InternalSpan[]): ScanCounts {
  let secrets = 0;
  let pii = 0;
  let customerIds = 0;
  for (const span of spans) {
    switch (span.kind) {
      case 'secret':
        secrets += 1;
        break;
      case 'pii':
        pii += 1;
        break;
      case 'customerId':
        customerIds += 1;
        break;
      default: {
        const exhaustive: never = span.kind;
        return exhaustive;
      }
    }
  }
  return { secrets, pii, customerIds };
}

function applyRedaction(text: string, spans: readonly InternalSpan[]): string {
  if (spans.length === 0) {
    return text;
  }
  let cursor = 0;
  let output = '';
  for (const span of spans) {
    output += text.slice(cursor, span.start);
    output += redactionMarker(span.label);
    cursor = span.end;
  }
  output += text.slice(cursor);
  return output;
}

/** Replaces every pattern match with a labelled redaction token; spans hold offsets only. */
export function redact(text: string, options?: RedactOptions): RedactResult {
  const patterns = allPatterns(options);
  const spans = collectSpans(text, patterns);
  const counts = countsFromSpans(spans);
  const redacted = applyRedaction(text, spans);
  return {
    text: redacted,
    counts,
    spans: spans.map((span) => ({
      kind: span.kind,
      label: span.label,
      start: span.start,
      end: span.end,
    })),
  };
}

/** Returns scan counts without mutating the input string. */
export function scan(text: string, options?: RedactOptions): ScanCounts {
  const patterns = allPatterns(options);
  const spans = collectSpans(text, patterns);
  return countsFromSpans(spans);
}
