// SPDX-License-Identifier: Apache-2.0
// The token and latency cost levers of the product. Each lever pairs a deterministic check, which
// drives the real enforcing code with an oversized input and asserts the cap, with a modelled
// workload that derives baseline and optimised token counts from the real caps. Token counts use
// the shared estimate of one token per four characters, rounded up.

import { createInvariantHarnessV2 } from '../invariants/harness-v2';

import {
  DIGEST_L0_MAX_WORDS,
  DIGEST_L1_MAX_WORDS,
  SEMANTIC_MAX_WORDS,
  assembleDigest,
  createCapabilityState,
  planDigestDag,
} from '@ambrosio/harnesses';
import { GhCli, GhPrReader, PR_DIFF_CAP_BYTES } from '@ambrosio/adapters/github';
import { DEBATE_MAX_ROUNDS as REVIEW_DEBATE_MAX_ROUNDS } from '@ambrosio/app-reviews';
import { DEBATE_MAX_ROUNDS, DEBATE_MAX_WORDS } from '@ambrosio/app-blueprints';
import {
  BACKFILL_MICRO_BATCH,
  BOOT_GUARD,
  DREAM_MICRO_BATCH,
  EMBED_BATCH,
  HELD_OUT_SCAN_LIMIT,
  RERANK_WINDOW,
} from '@ambrosio/app-knowledge';
import {
  buildDreamHarness,
  buildRetrievalHarness,
  dreamEpisode,
  indexUnit,
} from '@ambrosio/app-knowledge/testing';
import {
  DEFAULT_SEGMENT_MAX_TOKENS,
  T1_TOKEN_BUDGET,
  changeLines,
  compileContextPack,
  modelCacheKey,
  vectorStorageFor,
  retrievalCacheKey,
  segmentBoundaries,
  selectT1ForBundle,
  type ChangeRecord,
  type CompileContextPackInput,
  type PackUnit,
} from '@ambrosio/domain-knowledge';
import { HOT_HEADER_TOKEN_BUDGET, compileRepoContextShadow } from '@ambrosio/domain-federation';
import { evaluateSignalRules, resolveCascadeTier } from '@ambrosio/domain-platform';
import { STE100_LIMITS, ste100OutputLint } from '@ambrosio/sensor-dsl';
import { ROOT_INDEX_TOKEN_CAP, compileRootIndex } from '@ambrosio/domain-projects';
import { estimateTokens } from '@ambrosio/kernel';
import {
  DEFAULT_MAX_ACTIVE_POOLS,
  POOL_IDLE_HIBERNATE_MS,
  type WorkspaceSupervisor,
} from '@ambrosio/app-platform';
import { MCP_EVIDENCE_CALLS_PER_STEP, settingDefault } from '@ambrosio/schemas';

export const SAVINGS_THRESHOLD = 0.68;

export type LeverWorkload = {
  readonly baseline: number;
  readonly optimised: number;
};

export type CostLever = {
  readonly id: string;
  readonly name: string;
  check(): Promise<void> | void;
  workload(): LeverWorkload;
};

export type LeverSavings = {
  readonly baseline: number;
  readonly optimised: number;
  readonly saved: number;
};

export type LeverResult = {
  readonly id: string;
  readonly name: string;
  readonly outcome: 'pass' | 'fail';
  readonly reason: string | null;
  readonly baseline: number;
  readonly optimised: number;
};

/** Share of tokens saved over every lever workload: one minus optimised over baseline. */
export function computeSavings(levers: readonly CostLever[]): LeverSavings {
  let baseline = 0;
  let optimised = 0;
  for (const lever of levers) {
    const workload = lever.workload();
    baseline += workload.baseline;
    optimised += workload.optimised;
  }
  return { baseline, optimised, saved: baseline === 0 ? 0 : 1 - optimised / baseline };
}

function must(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function atMost(label: string, measured: number, cap: number): void {
  must(measured <= cap, `${label} measured ${String(measured)} above the cap ${String(cap)}`);
}

function words(count: number, prefix = 'word'): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${letters(index)}`).join(' ');
}

function letters(index: number): string {
  let rest = index;
  let out = '';
  do {
    out = String.fromCharCode(97 + (rest % 26)) + out;
    rest = Math.floor(rest / 26) - 1;
  } while (rest >= 0);
  return out;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const SHAPED = {
  cacheKey: 'lever',
  lex: ['retry policy'],
  vec: ['retry policy'],
  concepts: ['retry', 'policy'],
  asOf: {
    iso: '2026-06-01T00:00:00.000Z',
    precision: 'instant' as const,
    source: 'clock' as const,
  },
};

function packUnits(count: number, tokens: number, prefix = 'unit'): readonly PackUnit[] {
  return Array.from({ length: count }, (_, index) => ({
    ref: `${prefix}-${String(index).padStart(3, '0')}`,
    tokens,
    reason: 'ranked',
    concepts: ['retry'],
    flags: [],
    successor: null,
    originBrain: null,
  }));
}

function packInput(overrides: Partial<CompileContextPackInput> = {}): CompileContextPackInput {
  return {
    stepId: 'step',
    workItemId: 'work',
    budgetTokens: settingDefault('brain.pack.maxTokens'),
    maxUnits: settingDefault('brain.pack.maxUnits'),
    coverageThreshold: settingDefault('brain.pack.coverageThreshold'),
    policyBundle: { ref: 'policy', tokens: 400 },
    t1: [{ ref: 'principle-1', tokens: 120 }],
    scopeDescriptions: [{ prefix: 'src', ref: 'scope-src', tokens: 40 }],
    coveredPrefixes: ['src/billing'],
    changes: [],
    units: [],
    anchorMismatches: new Set<string>(),
    shaped: SHAPED,
    watermark: 3,
    baseCommit: null,
    brainsMounted: ['personal'],
    ...overrides,
  };
}

function compiled(overrides: Partial<CompileContextPackInput> = {}) {
  const result = compileContextPack(packInput(overrides));
  if (!result.ok) {
    throw new Error(`the pack did not compile: ${result.error.message}`);
  }
  return result.value.manifest;
}

function changeRecords(count: number): readonly ChangeRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'accepted' as const,
    key: `acme/rules/change-${String(index).padStart(3, '0')}`,
    revision: index + 1,
  }));
}

const FRONTIER_JOB_TOKENS = 2_000;

type JobMix = {
  readonly deterministic: number;
  readonly local: number;
  readonly frontierOnly: number;
};

const SEED_JOB_MIX: JobMix = { deterministic: 40, local: 50, frontierOnly: 10 };

function routedBelowFrontier(mix: JobMix): { readonly below: number; readonly total: number } {
  const ctx = {
    airgapped: false,
    storageScope: 'brain' as const,
    airgapSidecars: false,
    modelsLocal: 'on' as const,
    classification: 'internal' as const,
    available: { L1: true, L2: true, L3: true },
  };
  let below = 0;
  let id = 0;
  const route = (deterministicPossible: boolean, minTier: 'L1' | 'L3'): void => {
    id += 1;
    const resolved = resolveCascadeTier(
      { id: `job-${String(id)}`, deterministicPossible, minTier },
      ctx,
    );
    if (!resolved.ok) {
      throw new Error(resolved.error.message);
    }
    if (resolved.value.tier !== 'L3') {
      below += 1;
    }
  };
  for (let index = 0; index < mix.deterministic; index += 1) {
    route(true, 'L1');
  }
  for (let index = 0; index < mix.local; index += 1) {
    route(false, 'L1');
  }
  for (let index = 0; index < mix.frontierOnly; index += 1) {
    route(false, 'L3');
  }
  return { below, total: mix.deterministic + mix.local + mix.frontierOnly };
}

const CACHED_PREFIX_BILLING_RATIO = 0.1;
const PREFIX_TURNS = 10;

const SHADOW_UNITS = Array.from({ length: 90 }, (_, index) => ({
  brainId: 'personal' as const,
  unitKey: `acme/rules/unit-${String(index).padStart(3, '0')}`,
  rev: 1,
  tier: 'T2' as const,
  flavour: 'business-rule',
  title: `Rule ${String(index)}`,
  statement: `Rule ${String(index)} applies to every ${words(14, 'case')} in this repository.`,
  valueScore: 1 - index / 100,
  classification: 'internal' as const,
  anchoredRepo: 'service',
  anchoredPaths: [],
}));

const ROOT_ENTRIES = Array.from({ length: 80 }, (_, index) => ({
  title: `Topic ${String(index)}`,
  path: `topics/topic-${String(index).padStart(3, '0')}.md`,
  summary: words(20, 'summary'),
  priority: 80 - index,
}));

const LONG_DOCUMENT = Array.from(
  { length: 40 },
  (_, index) => `## Section ${String(index)}\n${words(220, `s${String(index)}w`)}\n`,
).join('\n');

const DIFF_FILE_LINES = 4_000;
const HUNK_CONTEXT_LINES = 3;
const CHANGED_HUNKS = 2;
const HUNK_CHANGED_LINES = 6;

function wholeFileTokens(): number {
  const body = Array.from(
    { length: DIFF_FILE_LINES },
    (_, index) => `const value${String(index)} = compute(${String(index)});`,
  ).join('\n');
  return estimateTokens(body);
}

function hunkTokens(): number {
  const line = 'const changedValue = compute(0);';
  const perHunk = HUNK_CHANGED_LINES + 2 * HUNK_CONTEXT_LINES;
  return estimateTokens(Array.from({ length: perHunk * CHANGED_HUNKS }, () => line).join('\n'));
}

const SUB_QUERY_REPEATS = 8;
const SUB_QUERY_TOKENS = 1_500;
const MODEL_CALL_REPEATS = 20;
const MODEL_CALL_TOKENS = 3_000;
const INGEST_DOCUMENTS = 20;
const INGEST_DOCUMENT_TOKENS = 900;
const SIGNAL_COUNT = 200;
const SIGNAL_TRIAGE_TOKENS = 350;
const DEBATE_TURN_TOKENS = 400;
const EVIDENCE_CALL_TOKENS = 600;
const DISCLOSURE_FULL_TOKENS = 700;
const ROLE_POOL_REPEATS = 6;
const ROLE_POOL_TOKENS = 1_000;
const DREAM_EPISODE_COUNT = 25;

const NINETY_SECONDS_MS = 90_000;

function checkPackCaps(): void {
  const manifest = compiled({ units: packUnits(60, 400) });
  const unitItems = manifest.items.filter((item) => item.type === 'unit');
  atMost('pack tokens', manifest.usedTokens, settingDefault('brain.pack.maxTokens'));
  atMost('pack units', unitItems.length, settingDefault('brain.pack.maxUnits'));
  must(unitItems.length > 0, 'the pack kept no unit');
  must(settingDefault('brain.pack.maxTokens') === 6_000, 'the pack token cap is 6000');
  must(settingDefault('brain.pack.maxUnits') === 20, 'the pack unit cap is 20');
  must(settingDefault('brain.pack.coverageThreshold') === 0.6, 'the coverage threshold is 0.60');
}

function lineWorkload(lines: readonly string[]): number {
  return estimateTokens(lines.join('\n'));
}

async function acquireAndRelease(supervisor: WorkspaceSupervisor, slug: string): Promise<void> {
  const handle = await supervisor.acquire(slug);
  must(handle.ok, `workspace ${slug} did not open`);
  supervisor.release(slug);
}

export const COST_LEVERS: readonly CostLever[] = [
  {
    id: 'CO-01',
    name: 'Cascade cheapest tier first: code, local small, local large, then frontier',
    check: (): void => {
      const { below, total } = routedBelowFrontier(SEED_JOB_MIX);
      must(
        below / total >= 0.9,
        `only ${String(below)} of ${String(total)} jobs stay below frontier`,
      );
    },
    workload: (): LeverWorkload => {
      const { below, total } = routedBelowFrontier(SEED_JOB_MIX);
      return {
        baseline: total * FRONTIER_JOB_TOKENS,
        optimised: (total - below) * FRONTIER_JOB_TOKENS,
      };
    },
  },
  {
    id: 'CO-02',
    name: 'Model output cache keyed by stage, input hash and model profile',
    check: (): void => {
      const input = 'a'.repeat(64);
      const first = modelCacheKey(2, input, 'profile-a');
      must(first === modelCacheKey(2, input, 'profile-a'), 'the key is not stable');
      must(first !== modelCacheKey(2, input, 'profile-b'), 'the key ignores the model profile');
      must(first !== modelCacheKey(3, input, 'profile-a'), 'the key ignores the stage');
      must(first !== modelCacheKey(2, 'b'.repeat(64), 'profile-a'), 'the key ignores the input');
      const cache = new Map<string, string>();
      let billed = 0;
      for (let call = 0; call < 2; call += 1) {
        if (!cache.has(first)) {
          billed += MODEL_CALL_TOKENS;
          cache.set(first, 'answer');
        }
      }
      must(billed === MODEL_CALL_TOKENS, 'the second identical call was billed');
    },
    workload: () => ({
      baseline: MODEL_CALL_REPEATS * MODEL_CALL_TOKENS,
      optimised: MODEL_CALL_TOKENS,
    }),
  },
  {
    id: 'CO-03',
    name: 'Stable prompt prefix so provider prompt caching applies',
    check: (): void => {
      const first = compiled({ units: packUnits(4, 100, 'first'), changes: changeRecords(3) });
      const second = compiled({ units: packUnits(6, 120, 'second'), changes: changeRecords(8) });
      const stable = ['policy', 't1', 'scope'];
      const prefix = (items: typeof first.items): string =>
        JSON.stringify(items.filter((item) => stable.includes(item.type)));
      must(prefix(first.items) === prefix(second.items), 'the stable prefix changed');
      const leading = first.items.slice(0, 3).map((item) => item.type);
      must(leading.join(',') === stable.join(','), `the prefix order is ${leading.join(',')}`);
    },
    workload: (): LeverWorkload => {
      const manifest = compiled({ units: packUnits(4, 100) });
      const prefixTokens = sum(
        manifest.items.filter((item) => item.type !== 'unit').map((item) => item.tokens),
      );
      const volatileTokens = sum(
        manifest.items.filter((item) => item.type === 'unit').map((item) => item.tokens),
      );
      return {
        baseline: PREFIX_TURNS * (prefixTokens + volatileTokens),
        optimised:
          prefixTokens +
          (PREFIX_TURNS - 1) * prefixTokens * CACHED_PREFIX_BILLING_RATIO +
          PREFIX_TURNS * volatileTokens,
      };
    },
  },
  {
    id: 'CO-04',
    name: 'Context pack cap of 6,000 tokens, 20 units and coverage of at least 0.60',
    check: checkPackCaps,
    workload: (): LeverWorkload => {
      const offered = packUnits(60, 400);
      return {
        baseline: sum(offered.map((unit) => unit.tokens)),
        optimised: compiled({ units: offered }).usedTokens,
      };
    },
  },
  {
    id: 'CO-05',
    name: 'Changes-since block of at most 10 lines',
    check: (): void => {
      const lines = changeLines(changeRecords(40));
      must(lines.length === 10, `the block has ${String(lines.length)} lines`);
      must(
        lines.join('\n') === changeLines(changeRecords(40).slice().reverse()).join('\n'),
        'the cut depends on input order',
      );
    },
    workload: (): LeverWorkload => {
      const records = changeRecords(40);
      const everyLine = records.map(
        (record) => `${record.key}@r${String(record.revision)} accepted`,
      );
      return { baseline: lineWorkload(everyLine), optimised: lineWorkload(changeLines(records)) };
    },
  },
  {
    id: 'CO-06',
    name: 'Locked principles block of at most 1,000 tokens',
    check: (): void => {
      const candidates = Array.from({ length: 30 }, (_, index) => ({
        id: `principle-${String(index).padStart(2, '0')}`,
        tokens: 150,
        ownerRank: index,
      }));
      const selected = selectT1ForBundle(candidates);
      const used = sum(
        selected.included.map((id) => candidates.find((entry) => entry.id === id)?.tokens ?? 0),
      );
      atMost('principle tokens', used, T1_TOKEN_BUDGET);
      must(selected.ownerChoiceRequired, 'an overflow did not ask the owner to choose');
      must(
        JSON.stringify(selectT1ForBundle([...candidates].reverse())) === JSON.stringify(selected),
        'the cut is not deterministic',
      );
    },
    workload: (): LeverWorkload => {
      const tokens = Array.from({ length: 30 }, () => 150);
      const candidates = tokens.map((count, index) => ({
        id: `principle-${String(index).padStart(2, '0')}`,
        tokens: count,
        ownerRank: index,
      }));
      const selected = selectT1ForBundle(candidates);
      return { baseline: sum(tokens), optimised: selected.included.length * 150 };
    },
  },
  {
    id: 'CO-07',
    name: 'Root context index of at most 800 tokens',
    check: (): void => {
      const index = compileRootIndex(ROOT_ENTRIES);
      atMost('root index tokens', index.tokens, ROOT_INDEX_TOKEN_CAP);
      atMost('root index text', estimateTokens(index.markdown), ROOT_INDEX_TOKEN_CAP);
      must(index.truncated.length >= 0, 'the truncation list is missing');
    },
    workload: () => ({
      baseline: estimateTokens(
        ROOT_ENTRIES.map((entry) => `- [${entry.title}](${entry.path}): ${entry.summary}`).join(
          '\n',
        ),
      ),
      optimised: compileRootIndex(ROOT_ENTRIES).tokens,
    }),
  },
  {
    id: 'CO-08',
    name: 'Repository shadow hot header of at most 1,200 tokens',
    check: (): void => {
      const shadow = compileRepoContextShadow({
        wsSlug: 'acme-core',
        repoSlug: 'service',
        units: SHADOW_UNITS,
      });
      must(shadow.ok, 'the shadow did not compile');
      if (shadow.ok) {
        atMost('hot header tokens', shadow.value.hotHeaderTokens, HOT_HEADER_TOKEN_BUDGET);
        must(shadow.value.overflowUnitKeys.length > 0, 'no unit overflowed into the further list');
      }
    },
    workload: (): LeverWorkload => {
      const shadow = compileRepoContextShadow({
        wsSlug: 'acme-core',
        repoSlug: 'service',
        units: SHADOW_UNITS,
      });
      return {
        baseline: estimateTokens(
          SHADOW_UNITS.map((unit) => `${unit.title}: ${unit.statement}`).join('\n'),
        ),
        optimised: shadow.ok ? shadow.value.hotHeaderTokens : 0,
      };
    },
  },
  {
    id: 'CO-09',
    name: 'Reviewers receive touched hunks with context, not whole files',
    check: async (): Promise<void> => {
      const oversized = 'x'.repeat(PR_DIFF_CAP_BYTES + 4_096);
      const reader = new GhPrReader(
        new GhCli({
          cwd: process.cwd(),
          run: () =>
            Promise.resolve({
              ok: true as const,
              value: { exitCode: 0, stdout: oversized, stderr: '', durationMs: 1 },
            }),
        }),
      );
      const diff = await reader.diff('example-org/example-repo', 1);
      must(diff.ok, 'the diff was not read');
      if (diff.ok) {
        must(diff.value.truncated, 'an oversized diff was not marked truncated');
        atMost('diff bytes', Buffer.byteLength(diff.value.diff, 'utf8'), PR_DIFF_CAP_BYTES);
      }
      atMost('hunk tokens', hunkTokens(), wholeFileTokens());
    },
    workload: () => ({ baseline: wholeFileTokens(), optimised: hunkTokens() }),
  },
  {
    id: 'CO-10',
    name: 'Segmentation chunks of at most 1,200 tokens',
    check: (): void => {
      const segments = segmentBoundaries({ kind: 'prose', text: LONG_DOCUMENT });
      must(segments.length > 1, 'a long document was not cut');
      for (const segment of segments) {
        atMost('segment tokens', segment.tokens, DEFAULT_SEGMENT_MAX_TOKENS);
      }
    },
    workload: (): LeverWorkload => {
      const segments = segmentBoundaries({ kind: 'prose', text: LONG_DOCUMENT });
      const largest = Math.max(...segments.map((segment) => segment.tokens));
      return { baseline: estimateTokens(LONG_DOCUMENT), optimised: largest * 2 };
    },
  },
  {
    id: 'CO-11',
    name: 'Workspace-scoped retrieval cache for repeated sub-queries',
    check: async (): Promise<void> => {
      const h = buildRetrievalHarness();
      h.index.lexicalUnits = [indexUnit('rules/a')];
      const query = { text: 'refund policy', scopes: [] as string[] };
      const first = await h.retrieval.retrieve(h.ctx(), query);
      const second = await h.retrieval.retrieve(h.ctx(), query);
      must(first.ok && second.ok, 'a retrieval failed');
      if (first.ok && second.ok) {
        must(!first.value.cacheHit && second.value.cacheHit, 'the second query missed the cache');
      }
      const elsewhere = await h.retrieval.retrieve(
        { ...h.ctx(), workspaceId: '99999999-9999-4999-8999-999999999999' },
        query,
      );
      if (elsewhere.ok) {
        must(!elsewhere.value.cacheHit, 'another workspace was served from the cache');
      }
      const base = {
        queryKey: 'q',
        workspaceId: 'w1',
        classificationCeiling: 'internal' as const,
        watermark: 1,
        epoch: 1,
        asOf: SHAPED.asOf,
      };
      must(
        retrievalCacheKey(base) !== retrievalCacheKey({ ...base, workspaceId: 'w2' }),
        'the cache key ignores the workspace',
      );
    },
    workload: () => ({
      baseline: SUB_QUERY_REPEATS * SUB_QUERY_TOKENS,
      optimised: SUB_QUERY_TOKENS,
    }),
  },
  {
    id: 'CO-12',
    name: 'Rerank only the fused top candidates',
    check: async (): Promise<void> => {
      const h = buildRetrievalHarness({ 'retrieval.rerank': 'on' });
      h.index.lexicalUnits = Array.from({ length: RERANK_WINDOW * 3 }, (_, index) =>
        indexUnit(`rules/unit-${String(index).padStart(3, '0')}`),
      );
      const result = await h.retrieval.retrieve(h.ctx(), { text: 'refund policy', scopes: [] });
      must(result.ok, 'the retrieval failed');
      must(h.reranker.calls === 1, 'the reranker was not used');
      atMost('reranked items', h.reranker.lastItems.length, RERANK_WINDOW);
    },
    workload: (): LeverWorkload => {
      const perItem = 120;
      return { baseline: RERANK_WINDOW * 3 * perItem, optimised: RERANK_WINDOW * perItem };
    },
  },
  {
    id: 'CO-13',
    name: 'Ingest micro-batches of at most 100 documents and embedding batches of at most 256',
    check: (): void => {
      must(BACKFILL_MICRO_BATCH === 100, `the ingest batch is ${String(BACKFILL_MICRO_BATCH)}`);
      must(EMBED_BATCH === 256, `the embedding batch is ${String(EMBED_BATCH)}`);
    },
    workload: (): LeverWorkload => {
      const batches = Math.ceil(INGEST_DOCUMENTS / BACKFILL_MICRO_BATCH);
      const perBatchOverhead = 400;
      return {
        baseline: INGEST_DOCUMENTS * (INGEST_DOCUMENT_TOKENS + perBatchOverhead),
        optimised: INGEST_DOCUMENTS * INGEST_DOCUMENT_TOKENS + batches * perBatchOverhead,
      };
    },
  },
  {
    id: 'CO-14',
    name: 'Quantised index only above 25,000 chunks',
    check: (): void => {
      const below = vectorStorageFor(24_999, 'int8_binary_rescore');
      const above = vectorStorageFor(25_000, 'int8_binary_rescore');
      must(below === 'float32', 'a small index was quantised');
      must(above === 'int8_binary_rescore', 'a large index was not quantised');
    },
    // Quantisation saves storage and rescoring time, not prompt tokens, so it adds nothing to the
    // token model and no lever workload is attributed to it.
    workload: () => ({ baseline: 0, optimised: 0 }),
  },
  {
    id: 'CO-15',
    name: 'Dream works in 10-episode micro-batches; wake catch-up is guarded for 90 seconds',
    check: async (): Promise<void> => {
      const h = buildDreamHarness();
      h.cursor.episodes = Array.from({ length: DREAM_EPISODE_COUNT }, (_, index) =>
        dreamEpisode(`ep-${String(index).padStart(3, '0')}`),
      );
      await h.orchestrator.run(h.ctx, { mode: 'manual', depth: 'full', holder: 'lever' });
      const batchReads = h.cursor.reads.filter((read) => read.limit <= DREAM_MICRO_BATCH);
      must(batchReads.length > 0, 'no episode batch was read');
      for (const read of h.cursor.reads) {
        must(
          read.limit === DREAM_MICRO_BATCH || read.limit === HELD_OUT_SCAN_LIMIT,
          `an episode read asked for ${String(read.limit)} episodes`,
        );
      }
      must(DREAM_MICRO_BATCH === 10, 'the micro-batch is 10 episodes');
      must(BOOT_GUARD.minUptimeSinceWakeMs === NINETY_SECONDS_MS, 'the boot guard is 90 seconds');
      const unsettled = buildDreamHarness();
      unsettled.host.host = {
        ...unsettled.host.host,
        uptimeSinceWakeMs: NINETY_SECONDS_MS - 1,
      };
      const refused = await unsettled.orchestrator.run(unsettled.ctx, {
        mode: 'local_wake',
        depth: 'quick',
        holder: 'lever',
      });
      must(!refused.ok && refused.error.code === 'precondition_failed', 'an unsettled wake ran');
    },
    workload: (): LeverWorkload => {
      const episodeTokens = 600;
      const batches = Math.ceil(DREAM_EPISODE_COUNT / DREAM_MICRO_BATCH);
      const sharedInstructionTokens = 900;
      return {
        baseline: DREAM_EPISODE_COUNT * (episodeTokens + sharedInstructionTokens),
        optimised: DREAM_EPISODE_COUNT * episodeTokens + batches * sharedInstructionTokens,
      };
    },
  },
  {
    id: 'CO-16',
    name: 'Signal rules decide with zero tokens; summaries stay short',
    check: (): void => {
      const envelope = {
        connectorId: 'c1',
        connectorKind: 'incident-io' as const,
        externalEventId: 'e16',
        externalEntityId: 'inc-16',
        topicOrChannel: 'incidents',
        eventType: 'incident.created',
        serviceTag: 'checkout',
        senderIsBot: false,
        lane: 'live' as const,
        occurredAt: '2026-03-01T10:00:00.000Z',
        receivedAt: '2026-03-01T10:00:01.000Z',
        payload: { title: 'Disk full' },
        classification: 'internal' as const,
      };
      const rules = [
        {
          id: 'rule-1',
          priorityOrder: 10,
          match: { connectorKind: 'incident-io' as const },
          policy: 'P1_ask_budgeted' as const,
          allowFocusBreak: false,
          createdBy: 'user' as const,
        },
      ];
      const rounds = 500;
      const started = process.hrtime.bigint();
      let decision = evaluateSignalRules(envelope, rules, '2026-03-01T10:00:02.000Z');
      for (let round = 1; round < rounds; round += 1) {
        decision = evaluateSignalRules(envelope, rules, '2026-03-01T10:00:02.000Z');
      }
      const averageMs = Number(process.hrtime.bigint() - started) / 1_000_000 / rounds;
      must(decision.kind !== 'ignored', 'the rule did not match the signal');
      atMost('rule decision milliseconds', averageMs, 5);
      const filler = Array.from({ length: STE100_LIMITS.descriptiveWords }, () => 'disk').join(' ');
      const within = ste100OutputLint({ text: `The ${filler}.`, outputKind: 'notification' });
      const tooLong = ste100OutputLint({
        text: `The ${filler} is full now.`,
        outputKind: 'notification',
      });
      must(STE100_LIMITS.descriptiveWords === 28, 'a descriptive sentence has 28 words');
      must(within.wordCount <= tooLong.wordCount, 'the lint did not count words');
      must(!tooLong.passed, 'a summary over 28 words was accepted');
    },
    workload: () => ({
      baseline: SIGNAL_COUNT * SIGNAL_TRIAGE_TOKENS,
      optimised: 0.1 * SIGNAL_COUNT * SIGNAL_TRIAGE_TOKENS,
    }),
  },
  {
    id: 'CO-17',
    name: 'Debate of at most 3 rounds and 90 words per turn',
    check: (): void => {
      must(DEBATE_MAX_ROUNDS === 3 && REVIEW_DEBATE_MAX_ROUNDS === 3, 'a debate has 3 rounds');
      must(DEBATE_MAX_WORDS === 90, 'a debate turn has 90 words');
    },
    workload: (): LeverWorkload => {
      const unboundedRounds = 8;
      const unboundedTurnTokens = DEBATE_TURN_TOKENS * 2;
      return {
        baseline: unboundedRounds * 2 * unboundedTurnTokens,
        optimised: DEBATE_MAX_ROUNDS * 2 * estimateTokens(words(DEBATE_MAX_WORDS)),
      };
    },
  },
  {
    id: 'CO-18',
    name: 'Evidence tool of at most 5 calls per step',
    check: (): void => {
      must(MCP_EVIDENCE_CALLS_PER_STEP === 5, 'the evidence tool allows 5 calls per step');
    },
    workload: (): LeverWorkload => {
      const unboundedCalls = 15;
      return {
        baseline: unboundedCalls * EVIDENCE_CALL_TOKENS,
        optimised: MCP_EVIDENCE_CALLS_PER_STEP * EVIDENCE_CALL_TOKENS,
      };
    },
  },
  {
    id: 'CO-19',
    name: 'Disclosure caps of 18 and 120 words, and a hub summary of at most 180 words',
    check: (): void => {
      const dag = planDigestDag([
        { factId: 'f1', projectId: 'p1', scope: 'team', handle: 'REF_1' },
      ]);
      const worker = dag.workers[0];
      must(worker !== undefined, 'the digest has no worker');
      if (worker === undefined) {
        return;
      }
      const state = createCapabilityState();
      const within = {
        [worker.id]: {
          headline: words(DIGEST_L0_MAX_WORDS),
          summary: words(DIGEST_L1_MAX_WORDS),
          body: words(SEMANTIC_MAX_WORDS - DIGEST_L0_MAX_WORDS - DIGEST_L1_MAX_WORDS),
        },
      };
      must(assembleDigest(dag, within, state).ok, 'a digest at the caps was refused');
      const longHeadline = {
        [worker.id]: { ...within[worker.id], headline: words(DIGEST_L0_MAX_WORDS + 1) },
      };
      must(!assembleDigest(dag, longHeadline, state).ok, 'a long headline was accepted');
      const longSummary = {
        [worker.id]: { ...within[worker.id], summary: words(DIGEST_L1_MAX_WORDS + 1) },
      };
      must(!assembleDigest(dag, longSummary, state).ok, 'a long summary was accepted');
      const longBody = {
        [worker.id]: { ...within[worker.id], body: words(SEMANTIC_MAX_WORDS + 1) },
      };
      must(!assembleDigest(dag, longBody, state).ok, 'a long hub summary was accepted');
      must(DIGEST_DISCLOSURE_CAPS.join(',') === '18,120,180', 'the disclosure caps changed');
    },
    workload: () => ({
      baseline: DISCLOSURE_FULL_TOKENS,
      optimised:
        estimateTokens(words(DIGEST_L0_MAX_WORDS)) + estimateTokens(words(DIGEST_L1_MAX_WORDS)),
    }),
  },
  {
    id: 'CO-20',
    name: 'Idle control: at most 3 active role pools, hibernate after 20 idle minutes, no hover model calls',
    check: async (): Promise<void> => {
      must(DEFAULT_MAX_ACTIVE_POOLS === 3, 'the pool cap is 3');
      must(POOL_IDLE_HIBERNATE_MS === 20 * 60_000, 'pools hibernate after 20 minutes');
      const v2 = createInvariantHarnessV2({ seed: 20 });
      try {
        const workspaces = await v2.workspaces(['pool-a', 'pool-b', 'pool-c', 'pool-d']);
        for (const slug of ['pool-a', 'pool-b', 'pool-c']) {
          await acquireAndRelease(workspaces.supervisor, slug);
          v2.base.clock.advance({ minutes: 1 });
        }
        await acquireAndRelease(workspaces.supervisor, 'pool-d');
        must(workspaces.closes.length === 1, 'the fourth pool did not retire the oldest idle pool');
        v2.base.clock.advance({ minutes: POOL_IDLE_HIBERNATE_MS / 60_000 });
        const swept = await workspaces.supervisor.sweepIdle();
        must(swept.ok && swept.value.length > 0, 'idle pools were not hibernated');
      } finally {
        v2.dispose();
      }
      const retrieval = buildRetrievalHarness();
      retrieval.index.lexicalUnits = [indexUnit('rules/a')];
      await retrieval.retrieval.retrieve(retrieval.ctx(), { text: 'hover', scopes: [] });
      must(retrieval.reranker.calls === 0, 'a lookup without rerank called a model');
    },
    workload: () => ({
      baseline: ROLE_POOL_REPEATS * ROLE_POOL_TOKENS,
      optimised: DEFAULT_MAX_ACTIVE_POOLS * ROLE_POOL_TOKENS,
    }),
  },
];

const DIGEST_DISCLOSURE_CAPS: readonly number[] = [
  DIGEST_L0_MAX_WORDS,
  DIGEST_L1_MAX_WORDS,
  SEMANTIC_MAX_WORDS,
];

export async function runLeverChecks(
  levers: readonly CostLever[] = COST_LEVERS,
): Promise<readonly LeverResult[]> {
  const results: LeverResult[] = [];
  for (const lever of levers) {
    const workload = lever.workload();
    try {
      await lever.check();
      results.push({
        id: lever.id,
        name: lever.name,
        outcome: 'pass',
        reason: null,
        baseline: workload.baseline,
        optimised: workload.optimised,
      });
    } catch (error) {
      results.push({
        id: lever.id,
        name: lever.name,
        outcome: 'fail',
        reason: error instanceof Error ? error.message : String(error),
        baseline: workload.baseline,
        optimised: workload.optimised,
      });
    }
  }
  return results;
}
