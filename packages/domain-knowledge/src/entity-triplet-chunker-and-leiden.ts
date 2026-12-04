// SPDX-License-Identifier: Apache-2.0
// Chunk-cut protection for facts that must stay whole, and seeded Leiden community detection.

import { estimateTokens } from '@ambrosio/kernel';

export type ProtectedSpanKind = 'ast_symbol' | 'sql_column_def' | 'triplet';

export type ProtectedSpan = {
  readonly start: number;
  readonly end: number;
  readonly kind: ProtectedSpanKind;
};

export const DEFAULT_CHUNK_MAX_TOKENS = 1200;

export type ProtectedCuts = {
  readonly cuts: readonly number[];
  readonly oversized: readonly ProtectedSpan[];
};

/**
 * Moves every cut that lands strictly inside a span to the span end, or to the span start when the
 * span alone exceeds the token budget (such a span is reported as oversized). Result is sorted,
 * unique and inside the text.
 */
export function protectSpansDetailed(
  text: string,
  spans: readonly ProtectedSpan[],
  cuts: readonly number[],
  maxTokens: number = DEFAULT_CHUNK_MAX_TOKENS,
): ProtectedCuts {
  const valid = spans.filter((s) => s.start >= 0 && s.end <= text.length && s.start < s.end);
  const oversized = valid.filter((s) => estimateTokens(text.slice(s.start, s.end)) > maxTokens);
  let current = [...cuts];
  for (let pass = 0; pass <= valid.length; pass += 1) {
    let changed = false;
    current = current.map((cut) => {
      for (const span of valid) {
        if (cut > span.start && cut < span.end) {
          changed = true;
          return oversized.includes(span) ? span.start : span.end;
        }
      }
      return cut;
    });
    if (!changed) {
      break;
    }
  }
  const unique = [...new Set(current)].filter((c) => c > 0 && c < text.length);
  unique.sort((a, b) => a - b);
  return { cuts: unique, oversized };
}

export function protectSpans(
  text: string,
  spans: readonly ProtectedSpan[],
  cuts: readonly number[],
): readonly number[] {
  return protectSpansDetailed(text, spans, cuts).cuts;
}

export type CommunityGraph = {
  readonly nodes: readonly string[];
  readonly edges: readonly { readonly a: string; readonly b: string; readonly w: number }[];
};

export type LeidenOptions = {
  readonly seed: number;
  readonly resolution: number;
  readonly quality: 'modularity' | 'cpm';
  readonly maxIterations: number;
};

/** Small seeded generator so identical inputs give identical communities. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Level = {
  readonly n: number;
  readonly adj: Map<number, number>[];
  readonly self: number[];
  readonly size: number[];
};

const EPSILON = 1e-12;

function shuffled(count: number, random: () => number): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const a = order[i] ?? 0;
    order[i] = order[j] ?? 0;
    order[j] = a;
  }
  return order;
}

function degreeOf(level: Level, v: number): number {
  let total = 2 * (level.self[v] ?? 0);
  for (const w of level.adj[v]?.values() ?? []) {
    total += w;
  }
  return total;
}

function penaltyFor(
  opts: LeidenOptions,
  twoM: number,
  vDegree: number,
  vSize: number,
  cDegree: number,
  cSize: number,
): number {
  return opts.quality === 'modularity'
    ? (opts.resolution * vDegree * cDegree) / twoM
    : opts.resolution * vSize * cSize;
}

function localMoving(
  level: Level,
  comm: number[],
  order: readonly number[],
  opts: LeidenOptions,
  twoM: number,
): void {
  const degree = Array.from({ length: level.n }, (_, v) => degreeOf(level, v));
  const commDegree = new Array<number>(level.n).fill(0);
  const commSize = new Array<number>(level.n).fill(0);
  for (let v = 0; v < level.n; v += 1) {
    const c = comm[v] ?? v;
    commDegree[c] = (commDegree[c] ?? 0) + (degree[v] ?? 0);
    commSize[c] = (commSize[c] ?? 0) + (level.size[v] ?? 1);
  }
  for (let pass = 0; pass < opts.maxIterations; pass += 1) {
    let moved = false;
    for (const v of order) {
      const old = comm[v] ?? v;
      const kv = degree[v] ?? 0;
      const sv = level.size[v] ?? 1;
      commDegree[old] = (commDegree[old] ?? 0) - kv;
      commSize[old] = (commSize[old] ?? 0) - sv;
      const toComm = new Map<number, number>();
      for (const [u, w] of level.adj[v] ?? []) {
        const c = comm[u] ?? u;
        toComm.set(c, (toComm.get(c) ?? 0) + w);
      }
      const gainOf = (c: number): number =>
        (toComm.get(c) ?? 0) - penaltyFor(opts, twoM, kv, sv, commDegree[c] ?? 0, commSize[c] ?? 0);
      let best = old;
      let bestGain = gainOf(old);
      for (const c of [...toComm.keys()].sort((a, b) => a - b)) {
        const gain = gainOf(c);
        if (gain > bestGain + EPSILON) {
          best = c;
          bestGain = gain;
        }
      }
      if (bestGain < -EPSILON) {
        const empty = commSize.findIndex((s, c) => s === 0 && (commDegree[c] ?? 0) === 0);
        if (empty !== -1) {
          best = empty;
        }
      }
      comm[v] = best;
      commDegree[best] = (commDegree[best] ?? 0) + kv;
      commSize[best] = (commSize[best] ?? 0) + sv;
      if (best !== old) {
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }
}

function refine(
  level: Level,
  comm: readonly number[],
  order: readonly number[],
  opts: LeidenOptions,
  twoM: number,
): number[] {
  const refined = Array.from({ length: level.n }, (_, v) => v);
  const degree = Array.from({ length: level.n }, (_, v) => degreeOf(level, v));
  const commDegree = new Map<number, number>();
  const commSize = new Map<number, number>();
  for (let v = 0; v < level.n; v += 1) {
    const c = comm[v] ?? v;
    commDegree.set(c, (commDegree.get(c) ?? 0) + (degree[v] ?? 0));
    commSize.set(c, (commSize.get(c) ?? 0) + (level.size[v] ?? 1));
  }
  const rDegree = [...degree];
  const rSize = Array.from({ length: level.n }, (_, v) => level.size[v] ?? 1);
  const rCount = new Array<number>(level.n).fill(1);
  const rToRest = new Array<number>(level.n).fill(0);
  for (let v = 0; v < level.n; v += 1) {
    for (const [u, w] of level.adj[v] ?? []) {
      if ((comm[u] ?? u) === (comm[v] ?? v)) {
        rToRest[v] = (rToRest[v] ?? 0) + w;
      }
    }
  }
  const connected = (r: number, c: number): boolean =>
    (rToRest[r] ?? 0) + EPSILON >=
    penaltyFor(
      opts,
      twoM,
      rDegree[r] ?? 0,
      rSize[r] ?? 1,
      (commDegree.get(c) ?? 0) - (rDegree[r] ?? 0),
      (commSize.get(c) ?? 0) - (rSize[r] ?? 1),
    );
  for (const v of order) {
    const c = comm[v] ?? v;
    if (refined[v] !== v || rCount[v] !== 1 || !connected(v, c)) {
      continue;
    }
    const toRefined = new Map<number, number>();
    for (const [u, w] of level.adj[v] ?? []) {
      if ((comm[u] ?? u) === c) {
        const r = refined[u] ?? u;
        toRefined.set(r, (toRefined.get(r) ?? 0) + w);
      }
    }
    let target = -1;
    let targetGain = Number.NEGATIVE_INFINITY;
    for (const r of [...toRefined.keys()].sort((a, b) => a - b)) {
      if (r === v || !connected(r, c)) {
        continue;
      }
      const gain =
        (toRefined.get(r) ?? 0) -
        penaltyFor(opts, twoM, degree[v] ?? 0, level.size[v] ?? 1, rDegree[r] ?? 0, rSize[r] ?? 1);
      if (gain >= -EPSILON && gain > targetGain + EPSILON) {
        target = r;
        targetGain = gain;
      }
    }
    if (target !== -1) {
      rToRest[target] =
        (rToRest[target] ?? 0) + (rToRest[v] ?? 0) - 2 * (toRefined.get(target) ?? 0);
      rDegree[target] = (rDegree[target] ?? 0) + (degree[v] ?? 0);
      rSize[target] = (rSize[target] ?? 0) + (level.size[v] ?? 1);
      rCount[target] = (rCount[target] ?? 0) + 1;
      refined[v] = target;
    }
  }
  return refined;
}

function aggregate(
  level: Level,
  refined: readonly number[],
  comm: readonly number[],
): {
  readonly next: Level;
  readonly nextComm: number[];
  readonly index: ReadonlyMap<number, number>;
} {
  const index = new Map<number, number>();
  for (const r of refined) {
    if (!index.has(r)) {
      index.set(r, index.size);
    }
  }
  const n = index.size;
  const adj = Array.from({ length: n }, () => new Map<number, number>());
  const self = new Array<number>(n).fill(0);
  const size = new Array<number>(n).fill(0);
  const commOf = new Array<number>(n).fill(-1);
  for (let u = 0; u < level.n; u += 1) {
    const a = index.get(refined[u] ?? u) ?? 0;
    size[a] = (size[a] ?? 0) + (level.size[u] ?? 1);
    self[a] = (self[a] ?? 0) + (level.self[u] ?? 0);
    if (commOf[a] === -1) {
      commOf[a] = comm[u] ?? u;
    }
    for (const [v, w] of level.adj[u] ?? []) {
      const b = index.get(refined[v] ?? v) ?? 0;
      if (a === b) {
        if (u < v) {
          self[a] = (self[a] ?? 0) + w;
        }
      } else {
        adj[a]?.set(b, (adj[a]?.get(b) ?? 0) + w);
      }
    }
  }
  const firstOfComm = new Map<number, number>();
  const nextComm = commOf.map((c, a) => {
    const first = firstOfComm.get(c);
    if (first === undefined) {
      firstOfComm.set(c, a);
      return a;
    }
    return first;
  });
  return { next: { n, adj, self, size }, nextComm, index };
}

/**
 * Leiden community detection: local moving, refinement and aggregation. Node order is shuffled by
 * a seeded generator; communities are ordered by size (largest first), then by first member, and
 * members are sorted, so the same seed and graph always give the same answer.
 */
export function leidenCommunities(
  graph: CommunityGraph,
  opts: LeidenOptions,
): readonly (readonly string[])[] {
  const names = [...new Set(graph.nodes)];
  const position = new Map(names.map((name, i) => [name, i]));
  const adj = Array.from({ length: names.length }, () => new Map<number, number>());
  const self = new Array<number>(names.length).fill(0);
  for (const edge of graph.edges) {
    const a = position.get(edge.a);
    const b = position.get(edge.b);
    if (a === undefined || b === undefined || !(edge.w > 0) || !Number.isFinite(edge.w)) {
      continue;
    }
    if (a === b) {
      self[a] = (self[a] ?? 0) + edge.w;
    } else {
      adj[a]?.set(b, (adj[a]?.get(b) ?? 0) + edge.w);
      adj[b]?.set(a, (adj[b]?.get(a) ?? 0) + edge.w);
    }
  }
  let level: Level = {
    n: names.length,
    adj,
    self,
    size: new Array<number>(names.length).fill(1),
  };
  let twoM = 0;
  for (let v = 0; v < level.n; v += 1) {
    twoM += degreeOf(level, v);
  }
  const random = mulberry32(opts.seed);
  let comm = Array.from({ length: level.n }, (_, v) => v);
  const memberOf = Array.from({ length: level.n }, (_, v) => v);

  if (twoM > 0) {
    for (let iteration = 0; iteration < opts.maxIterations; iteration += 1) {
      localMoving(level, comm, shuffled(level.n, random), opts, twoM);
      if (new Set(comm).size === level.n) {
        break;
      }
      const refined = refine(level, comm, shuffled(level.n, random), opts, twoM);
      if (new Set(refined).size === level.n) {
        break;
      }
      const step = aggregate(level, refined, comm);
      for (let o = 0; o < memberOf.length; o += 1) {
        memberOf[o] = step.index.get(refined[memberOf[o] ?? 0] ?? 0) ?? 0;
      }
      level = step.next;
      comm = step.nextComm;
    }
  }

  const groups = new Map<number, string[]>();
  names.forEach((name, o) => {
    const c = comm[memberOf[o] ?? o] ?? o;
    const list = groups.get(c) ?? [];
    list.push(name);
    groups.set(c, list);
  });
  const result = [...groups.values()].map((members) => members.sort());
  result.sort((x, y) => {
    if (y.length !== x.length) {
      return y.length - x.length;
    }
    const a = x[0] ?? '';
    const b = y[0] ?? '';
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return result;
}
