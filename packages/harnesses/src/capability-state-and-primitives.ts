// SPDX-License-Identifier: Apache-2.0
// Externalised capability state with opaque citation handles and deterministic code primitives.

import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';

import { appError, err, ok, parseIso, type Result } from '@ambrosio/kernel';

export interface CitationEntry {
  readonly citationId: string;
  readonly locator: string;
  /** Knowledge unit reference in `key@rN` form. */
  readonly unitRef: string;
  readonly rawNumbers: readonly number[];
}

export interface CapabilityState {
  readonly entries: ReadonlyMap<string, CitationEntry>;
}

export interface HandleCounter {
  next(): number;
}

const HANDLE_PATTERN = /\[REF_(\d+)\]/g;

export function createCapabilityState(): CapabilityState {
  return { entries: new Map() };
}

/** Adds a citation under a new sequential handle; the previous state is left untouched. */
export function registerCitation(
  state: CapabilityState,
  entry: CitationEntry,
  counter: HandleCounter,
): { readonly state: CapabilityState; readonly handle: string } {
  const handle = `REF_${counter.next()}`;
  const entries = new Map(state.entries);
  entries.set(handle, { ...entry, rawNumbers: [...entry.rawNumbers] });
  return { state: { entries }, handle };
}

function forgedHandle(handle: string): Result<never> {
  return err(
    appError('validation_failed', `Citation handle ${handle} was never issued.`, {
      reason: 'forged_citation_handle',
      handle,
    }),
  );
}

/** Replaces every `[REF_n]` handle with its citation; an unknown handle fails closed. */
export function resolveHandles(text: string, state: CapabilityState): Result<string> {
  let forged: string | undefined;
  const resolved = text.replace(HANDLE_PATTERN, (match, digits: string) => {
    const handle = `REF_${digits}`;
    const entry = state.entries.get(handle);
    if (entry === undefined) {
      forged ??= handle;
      return match;
    }
    return `[${entry.citationId} ${entry.locator}]`;
  });
  if (forged !== undefined) return forgedHandle(forged);
  return ok(resolved);
}

/** Returns the handles named in the text in order of first appearance. */
export function referencedHandles(text: string): readonly string[] {
  const seen: string[] = [];
  for (const match of text.matchAll(HANDLE_PATTERN)) {
    const handle = `REF_${match[1] ?? ''}`;
    if (!seen.includes(handle)) seen.push(handle);
  }
  return seen;
}

const NUMBER_PATTERN = /-?\d+(?:\.\d+)?/g;

/** Every number in the text must appear in the raw numbers of a citation the text references. */
export function verifyExtractiveNumbers(text: string, state: CapabilityState): Result<void> {
  const allowed = new Set<number>();
  for (const handle of referencedHandles(text)) {
    const entry = state.entries.get(handle);
    if (entry === undefined) return forgedHandle(handle);
    for (const value of entry.rawNumbers) allowed.add(value);
  }
  const stripped = text.replace(HANDLE_PATTERN, ' ').replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');
  for (const match of stripped.matchAll(NUMBER_PATTERN)) {
    const value = Number(match[0]);
    if (!allowed.has(value)) {
      return err(
        appError('validation_failed', `The number ${match[0]} is not backed by a cited source.`, {
          reason: 'numeric_drift',
          value: match[0],
        }),
      );
    }
  }
  return ok(undefined);
}

export function exactLookup<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  wanted: string,
): readonly T[] {
  return items.filter((item) => keyOf(item) === wanted);
}

export function setIntersection<T extends string | number>(
  a: readonly T[],
  b: readonly T[],
): readonly T[] {
  const right = new Set(b);
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of a) {
    if (right.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function dedupeBy<T>(items: readonly T[], keyOf: (item: T) => string): readonly T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/** Counts items per key; entries are ordered by key. */
export function countBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): readonly { readonly key: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
    .map(([key, count]) => ({ key, count }));
}

/** Stable ascending sort by ISO-8601 timestamp; an unparsable timestamp fails closed. */
export function sortChronological<T>(
  items: readonly T[],
  timestampOf: (item: T) => string,
): Result<readonly T[]> {
  const keyed: { item: T; at: number; index: number }[] = [];
  for (const [index, item] of items.entries()) {
    const parsed = parseIso(timestampOf(item));
    if (!parsed.ok) return parsed;
    keyed.push({ item, at: parsed.value.getTime(), index });
  }
  keyed.sort((a, b) => a.at - b.at || a.index - b.index);
  return ok(keyed.map((entry) => entry.item));
}

/** Kahn ordering with alphabetical tie-breaks; a cycle is a conflict. */
export function topologicalSort(
  nodes: readonly string[],
  edges: readonly { readonly from: string; readonly to: string }[],
): Result<readonly string[]> {
  const known = new Set(nodes);
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of known) incoming.set(node, 0);
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) {
      return err(
        appError('validation_failed', 'An edge names an unknown node.', {
          reason: 'unknown_graph_node',
          from: edge.from,
          to: edge.to,
        }),
      );
    }
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  }
  const ready = [...known].filter((node) => incoming.get(node) === 0).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const node = ready.shift();
    if (node === undefined) break;
    order.push(node);
    for (const target of outgoing.get(node) ?? []) {
      const remaining = (incoming.get(target) ?? 0) - 1;
      incoming.set(target, remaining);
      if (remaining === 0) {
        ready.push(target);
        ready.sort();
      }
    }
  }
  if (order.length !== known.size) {
    return err(appError('conflict', 'The graph contains a cycle.', { reason: 'graph_cycle' }));
  }
  return ok(order);
}

const MICRO = 1_000_000;

/** Sums in integer micro-units so repeated additions never drift. */
export function sumBy<T>(items: readonly T[], valueOf: (item: T) => number): number {
  let total = 0;
  for (const item of items) total += Math.round(valueOf(item) * MICRO);
  return total / MICRO;
}

export function meanBy<T>(items: readonly T[], valueOf: (item: T) => number): Result<number> {
  if (items.length === 0) {
    return err(
      appError('validation_failed', 'A mean needs at least one value.', { reason: 'empty_mean' }),
    );
  }
  return ok(Math.round((sumBy(items, valueOf) / items.length) * MICRO) / MICRO);
}

export const SEMANTIC_MAX_WORDS = 180 as const;

export interface SemanticPrimitive<I = unknown, O = unknown> {
  readonly id: string;
  readonly inputSchema: TSchema;
  readonly outputSchema: TSchema;
  readonly maxWords: typeof SEMANTIC_MAX_WORDS;
  /** Marker types for the typed input and output; never read at run time. */
  readonly types?: { readonly input: I; readonly output: O };
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/** Counts words in model text; each `[REF_n]` citation handle counts as one word. */
export function countDigestWords(text: string): number {
  const normalized = text.trim().replace(/\[REF_\d+\]/g, ' _ref_ ');
  if (normalized.length === 0) return 0;
  return normalized.split(/\s+/).filter((word) => word.length > 0).length;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

/** Accepts model output only when it matches the primitive schema and stays within the word cap. */
export function checkSemanticOutput<I, O>(
  output: unknown,
  primitive: SemanticPrimitive<I, O>,
): Result<O> {
  if (!Value.Check(primitive.outputSchema, output)) {
    return err(
      appError('validation_failed', `Output of ${primitive.id} does not match its schema.`, {
        reason: 'semantic_output_invalid',
        primitive: primitive.id,
      }),
    );
  }
  const strings: string[] = [];
  collectStrings(output, strings);
  const words = strings.reduce((sum, text) => sum + countWords(text), 0);
  if (words > primitive.maxWords) {
    return err(
      appError(
        'validation_failed',
        `Output of ${primitive.id} exceeds ${primitive.maxWords} words.`,
        {
          reason: 'word_cap_exceeded',
          primitive: primitive.id,
          words,
        },
      ),
    );
  }
  return ok(output as O);
}
