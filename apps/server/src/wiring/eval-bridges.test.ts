// SPDX-License-Identifier: Apache-2.0
import type { GateView, SandboxHandle } from '@ambrosio/app-eval';
import type { RetrievalQuery } from '@ambrosio/app-knowledge';
import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, canonicalJson, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import type { GoldenQuestion } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TestClock } from '../http/test-support.js';
import type { RetrievedUnit } from './bridge-call.js';
import {
  EVAL_ANSWER_JOB_TYPE,
  EVAL_JUDGE_JOB_TYPE,
  EvalArmContextBridge,
  EvalTuningBridge,
  GATE_JOB_TYPE,
  RouterEvalAnswerModel,
  RouterJudge,
  RouterModelProfileAvailability,
  createEvalBridges,
  type DraftedProbeLookup,
  type EvalRetrieval,
  type GitFileReader,
  type ModelProfileCatalog,
  type ResolvedModelProfile,
} from './eval-bridges.js';
import { FakeRouter, TEST_CONTEXT, batchResult } from './test-support.js';

const SCOPE = {
  ctx: TEST_CONTEXT,
  budgetWindow: '2026-03-02',
  containsCode: false,
  classification: 'internal',
} as const;

const PROFILE: ResolvedModelProfile = {
  profileId: 'judge-small',
  kind: 'local',
  modelId: 'small-model',
  maxOutputTokens: 512,
};

class FakeCatalog implements ModelProfileCatalog {
  readonly lookups: string[] = [];
  profile: ResolvedModelProfile | null = PROFILE;

  byId(profileId: string): Promise<Result<ResolvedModelProfile | null>> {
    this.lookups.push(`id:${profileId}`);
    return Promise.resolve(ok(this.profile));
  }

  forJobType(jobType: string): Promise<Result<ResolvedModelProfile | null>> {
    this.lookups.push(`job:${jobType}`);
    return Promise.resolve(ok(this.profile));
  }
}

const POLICY = { hash: 'sha256:' + 'a'.repeat(64), text: 'be precise' };

const ARM_INPUT = {
  arm: 'treatment',
  question: { id: 'q-1', question: 'What is the retention period?' },
  policy: POLICY,
  context: [{ ref: 'unit-a@2', text: 'Retention is 30 days.', unitKey: 'unit-a', score: 0.9 }],
} as const;

const LOCKED = {
  modelId: 'small-model',
  temperature: 0,
  maxOutputTokens: 512,
  policyBundleHash: POLICY.hash,
};

describe('RouterEvalAnswerModel', () => {
  function build(router: FakeRouter, catalog = new FakeCatalog()): RouterEvalAnswerModel {
    return new RouterEvalAnswerModel(
      router,
      catalog,
      { policyBundle: () => Promise.resolve(ok(POLICY)) },
      SCOPE,
    );
  }

  it('makes one background router call under the run context and returns the answer', async () => {
    const router = new FakeRouter(
      batchResult({ output: { text: '30 days', citations: ['unit-a@2'] }, latencyMs: 31 }),
    );

    const result = await build(router).answer(ARM_INPUT, LOCKED);

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.ctx).toBe(TEST_CONTEXT);
    expect(router.calls[0]?.job.lane).toBe('background');
    expect(router.calls[0]?.job.jobType).toBe(EVAL_ANSWER_JOB_TYPE);
    expect(router.calls[0]?.job.classification).toBe('internal');
    expect(result).toEqual(
      ok({ text: '30 days', citations: ['unit-a@2'], remoteTokens: 0, latencyMs: 31 }),
    );
  });

  it.each([
    ['cursor', 120],
    ['api', 120],
    ['local', 0],
    ['decision', 0],
  ] as const)('reports %s answers as %i remote tokens', async (provider, expected) => {
    const router = new FakeRouter(
      batchResult({ provider, tokens: 120, output: { text: 'a', citations: [] } }),
    );

    const result = await build(router).answer(ARM_INPUT, LOCKED);

    expect(result.ok && result.value.remoteTokens).toBe(expected);
  });

  it('returns a router failure unchanged', async () => {
    const router = new FakeRouter();
    const failure = appError('budget_exceeded', 'no budget left');
    router.failWith(failure);

    const result = await build(router).answer(ARM_INPUT, LOCKED);

    expect(result).toEqual(err(failure));
  });

  it('rejects an answer that does not match the answer shape', async () => {
    const router = new FakeRouter(batchResult({ output: { text: 5 } }));

    const result = await build(router).answer(ARM_INPUT, LOCKED);

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('wraps a thrown router failure as external_failed', async () => {
    const router = new FakeRouter();
    router.throwWith(new Error('offline'));

    const result = await build(router).answer(ARM_INPUT, LOCKED);

    expect(!result.ok && result.error.code).toBe('external_failed');
  });

  it('locks the profile model at temperature zero with the policy bundle hash', async () => {
    const result = await build(new FakeRouter()).paramsFor('judge-small');

    expect(result).toEqual(ok(LOCKED));
  });

  it('refuses parameters for a profile that is not configured', async () => {
    const catalog = new FakeCatalog();
    catalog.profile = null;

    const result = await build(new FakeRouter(), catalog).paramsFor('missing');

    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('RouterJudge', () => {
  const verdictOutput = { label: 'entailed', confidence: 0.8 };

  it('makes one router call and returns the parsed verdict', async () => {
    const router = new FakeRouter(
      batchResult({ output: verdictOutput, provider: 'api', tokens: 55 }),
    );

    const result = await new RouterJudge(router, SCOPE).label('claim', ['e1', 'e2'], 'judge-small');

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.job.jobType).toBe(EVAL_JUDGE_JOB_TYPE);
    expect(router.calls[0]?.job.input).toEqual({
      claim: 'claim',
      evidence: ['e1', 'e2'],
      profile: 'judge-small',
    });
    expect(result).toEqual(ok({ label: 'entailed', confidence: 0.8, remoteTokens: 55 }));
  });

  it('returns the verdict without consulting any calibration', async () => {
    const router = new FakeRouter(batchResult({ output: { ...verdictOutput, label: 'partial' } }));

    const result = await new RouterJudge(router, SCOPE).label('claim', [], 'uncalibrated-profile');

    expect(result).toEqual(ok({ label: 'partial', confidence: 0.8, remoteTokens: 0 }));
    expect(router.calls).toHaveLength(1);
  });

  it('rejects a reply with an unknown label or an out-of-range confidence', async () => {
    const unknownLabel = new FakeRouter(
      batchResult({ output: { label: 'maybe', confidence: 0.5 } }),
    );
    const overConfident = new FakeRouter(
      batchResult({ output: { label: 'entailed', confidence: 3 } }),
    );

    const first = await new RouterJudge(unknownLabel, SCOPE).label('c', [], 'p');
    const second = await new RouterJudge(overConfident, SCOPE).label('c', [], 'p');

    expect(!first.ok && first.error.code).toBe('validation_failed');
    expect(!second.ok && second.error.code).toBe('validation_failed');
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('unavailable', 'no provider');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('boom'));

    const first = await new RouterJudge(failing, SCOPE).label('c', [], 'p');
    const second = await new RouterJudge(throwing, SCOPE).label('c', [], 'p');

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('RouterModelProfileAvailability', () => {
  it('asks the catalog for the gate job type only', async () => {
    const catalog = new FakeCatalog();

    await new RouterModelProfileAvailability(catalog).check();

    expect(catalog.lookups).toEqual([`job:${GATE_JOB_TYPE}`]);
  });

  it('reports a usable local profile with its id', async () => {
    const result = await new RouterModelProfileAvailability(new FakeCatalog()).check();

    expect(result).toEqual(ok({ usable: true, allLocal: true, profileId: 'judge-small' }));
  });

  it('reports a usable remote profile as not all local', async () => {
    const catalog = new FakeCatalog();
    catalog.profile = { ...PROFILE, kind: 'cursor' };

    const result = await new RouterModelProfileAvailability(catalog).check();

    expect(result).toEqual(ok({ usable: true, allLocal: false, profileId: 'judge-small' }));
  });

  it('reports usable false when the router resolves no profile for the gate', async () => {
    const catalog = new FakeCatalog();
    catalog.profile = null;

    const result = await new RouterModelProfileAvailability(catalog).check();

    expect(result).toEqual(ok({ usable: false, allLocal: false, profileId: null }));
  });
});

describe('EvalTuningBridge', () => {
  class Drafts implements DraftedProbeLookup {
    readonly seen = new Set<string>();
    readonly drafted: unknown[] = [];

    has(_ctx: UseCaseContext, proposalId: string): Promise<Result<boolean>> {
      return Promise.resolve(ok(this.seen.has(proposalId)));
    }

    draft(_ctx: UseCaseContext, input: { sourceProposalId?: string }): Promise<Result<unknown>> {
      this.drafted.push(input);
      if (input.sourceProposalId !== undefined) {
        this.seen.add(input.sourceProposalId);
      }
      return Promise.resolve(ok(input));
    }
  }

  const probe = {
    proposalId: 'proposal-1',
    question: 'Which region hosts the archive?',
    sourceId: 'source-9',
    expectedUnitRefs: ['unit-a', 'unit-b'],
  };

  it('drafts once per proposal id and reports added false on a repeat', async () => {
    const drafts = new Drafts();
    const bridge = new EvalTuningBridge(drafts, drafts, new TestClock(), 'current');

    const first = await bridge.addConfirmedProbe(TEST_CONTEXT, probe);
    const repeat = await bridge.addConfirmedProbe(TEST_CONTEXT, probe);

    expect(first).toEqual(ok({ added: true }));
    expect(repeat).toEqual(ok({ added: false }));
    expect(drafts.drafted).toHaveLength(1);
  });

  it('drafts an ingest probe that cites the proposal and the expected units', async () => {
    const drafts = new Drafts();
    const bridge = new EvalTuningBridge(
      drafts,
      drafts,
      new TestClock(Date.parse('2026-03-02T09:00:00.000Z')),
      'current',
    );

    await bridge.addConfirmedProbe(TEST_CONTEXT, probe);

    expect(drafts.drafted).toEqual([
      {
        stratum: 'current',
        scope: 'source-9',
        asOf: '2026-03-02T09:00:00.000Z',
        origin: 'ingest-probe',
        question: 'Which region hosts the archive?',
        goldUnitKeys: ['unit-a', 'unit-b'],
        goldEvidence: [],
        sourceProposalId: 'proposal-1',
      },
    ]);
  });

  it('returns a draft failure unchanged and wraps a thrown one', async () => {
    const failure = appError('validation_failed', 'bad question');
    const failing = new EvalTuningBridge(
      { draft: () => Promise.resolve(err(failure)) },
      { has: () => Promise.resolve(ok(false)) },
      new TestClock(),
      'current',
    );
    const throwing = new EvalTuningBridge(
      { draft: () => Promise.reject(new Error('db down')) },
      { has: () => Promise.resolve(ok(false)) },
      new TestClock(),
      'current',
    );

    const first = await failing.addConfirmedProbe(TEST_CONTEXT, probe);
    const second = await throwing.addConfirmedProbe(TEST_CONTEXT, probe);

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('EvalArmContextBridge', () => {
  const unit = (key: string, rev: number, statement: string, score: number): RetrievedUnit => ({
    unitKey: key,
    rev,
    statement,
    scoreTrace: { fusedScore: score },
  });

  const question: GoldenQuestion = {
    id: '11111111-1111-4111-8111-111111111111',
    stratum: 'current',
    scope: 'scope-1',
    asOf: '2026-02-01T00:00:00.000Z',
    split: 'tuning',
    origin: 'intake',
    question: 'What is the retention period?',
    goldUnitKeys: ['unit-a'],
    goldEvidence: [],
    canary: 'amb-canary-22222222-2222-4222-8222-222222222222',
    status: 'confirmed',
    updatedAt: '2026-02-01T00:00:00.000Z',
  };

  const handle: SandboxHandle = {
    runId: 'run-1',
    runHex: 'abc',
    schema: 'eval_run_abc',
    scratchDir: '/tmp/abc',
  };

  type Harness = {
    readonly bridge: EvalArmContextBridge;
    readonly queries: {
      readonly via: string;
      readonly ctx: UseCaseContext;
      readonly query: RetrievalQuery;
    }[];
    readonly reads: { repo: string; commit: string; path: string }[];
    readonly policyCalls: { count: number };
  };

  function build(files: Record<string, string> = {}): Harness {
    const queries: Harness['queries'] = [];
    const reads: Harness['reads'] = [];
    const policyCalls = { count: 0 };
    const reader = (via: string): EvalRetrieval => ({
      retrieve: (ctx, query) => {
        queries.push({ via, ctx, query });
        return Promise.resolve(
          ok({
            hits: [
              unit('unit-a', 2, 'Retention is 30 days.', 0.9),
              unit('unit-b', 1, 'Backups nightly.', 0.4),
            ],
          }),
        );
      },
    });
    const git: GitFileReader = {
      readFileAtCommit: (input) => {
        reads.push(input);
        const file = files[`${input.repo}@${input.commit}:${input.path}`];
        return Promise.resolve(
          file === undefined ? err(appError('not_found', 'no such file')) : ok(file),
        );
      },
    };
    const bundleHash = 'sha256:' + 'b'.repeat(64);
    const bridge = new EvalArmContextBridge({
      ctx: TEST_CONTEXT,
      retrieval: {
        forSandbox: (h) => reader(`sandbox:${h.runId}`),
        forGate: (view) => reader(`gate:${view.changesetId ?? 'baseline'}`),
      },
      git,
      policy: {
        bundleFor: () => {
          policyCalls.count += 1;
          return Promise.resolve(
            ok({
              bundleHash,
              rules: ['rule one', 'rule two'],
              brainlifts: [],
              conventions: ['style'],
            }),
          );
        },
      },
      policyInput: { bundleKeys: ['core'], touchedPaths: [], labels: [] },
      scopes: ['team'],
      classificationCeiling: 'internal',
      countTokens: (text) => text.length,
    });
    return { bridge, queries, reads, policyCalls };
  }

  it('retrieves once on the sandbox service of the handle for the treatment arm', async () => {
    const { bridge, queries } = build();

    const result = await bridge.treatment(question, handle);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toEqual({
      via: 'sandbox:run-1',
      ctx: TEST_CONTEXT,
      query: {
        text: 'What is the retention period?',
        scopes: ['team'],
        asOf: '2026-02-01T00:00:00.000Z',
        classificationCeiling: 'internal',
      },
    });
    const items = [
      { ref: 'unit-a@2', text: 'Retention is 30 days.', unitKey: 'unit-a', score: 0.9 },
      { ref: 'unit-b@1', text: 'Backups nightly.', unitKey: 'unit-b', score: 0.4 },
    ];
    expect(result).toEqual(
      ok({
        items,
        manifestKeys: ['unit-a', 'unit-b'],
        tokens: 'Retention is 30 days.'.length + 'Backups nightly.'.length,
        packHash: sha256Hex(canonicalJson(items.map((item) => [item.ref, item.text]))),
      }),
    );
  });

  it('retrieves once on the gate view service at the view watermark', async () => {
    const { bridge, queries } = build();
    const view: GateView = { changesetId: 'changeset-4', watermark: 41 };

    await bridge.treatmentForGate(question, view);

    expect(queries).toHaveLength(1);
    expect(queries[0]?.via).toBe('gate:changeset-4');
    expect(queries[0]?.query).toEqual({
      text: 'What is the retention period?',
      scopes: ['team'],
      watermark: 41,
      classificationCeiling: 'internal',
    });
  });

  it('returns a retrieval failure unchanged', async () => {
    const failure = appError('unavailable', 'index rebuilding');
    const bridge = new EvalArmContextBridge({
      ctx: TEST_CONTEXT,
      retrieval: {
        forSandbox: () => ({ retrieve: () => Promise.resolve(err(failure)) }),
        forGate: () => ({ retrieve: () => Promise.reject(new Error('gone')) }),
      },
      git: { readFileAtCommit: () => Promise.resolve(ok('')) },
      policy: { bundleFor: () => Promise.resolve(err(failure)) },
      policyInput: { bundleKeys: [], touchedPaths: [], labels: [] },
      scopes: [],
      classificationCeiling: 'public',
      countTokens: () => 0,
    });

    const sandbox = await bridge.treatment(question, handle);
    const gate = await bridge.treatmentForGate(question, { changesetId: null, watermark: 1 });
    const policy = await bridge.policyBundle();

    expect(sandbox).toEqual(err(failure));
    expect(!gate.ok && gate.error.code).toBe('external_failed');
    expect(policy).toEqual(err(failure));
  });

  it('reads the file at its commit and returns the hashed span', async () => {
    const { bridge, reads } = build({
      'acme/docs@abcdef1:guide/retention.md': 'one\ntwo\nthree\nfour',
    });
    const locator = 'gh:acme/docs@abcdef1:guide/retention.md#L2-L3';

    const result = await bridge.goldSpans([locator]);

    expect(reads).toEqual([{ repo: 'acme/docs', commit: 'abcdef1', path: 'guide/retention.md' }]);
    expect(result).toEqual(
      ok([{ locator, text: 'two\nthree', spanSha256: sha256Hex('two\nthree') }]),
    );
  });

  it('refuses a malformed locator and a span outside the file', async () => {
    const { bridge } = build({ 'acme/docs@abcdef1:a.md': 'one\ntwo' });

    const malformed = await bridge.goldSpans(['not-a-locator']);
    const outside = await bridge.goldSpans(['gh:acme/docs@abcdef1:a.md#L2-L5']);

    expect(!malformed.ok && malformed.error.code).toBe('validation_failed');
    expect(!outside.ok && outside.error.code).toBe('validation_failed');
  });

  it('returns a git failure unchanged', async () => {
    const { bridge } = build();

    const result = await bridge.goldSpans(['gh:acme/docs@abcdef1:missing.md#L1-L1']);

    expect(!result.ok && result.error.code).toBe('not_found');
  });

  it('returns the policy bundle the policy service compiles', async () => {
    const { bridge, policyCalls } = build();

    const result = await bridge.policyBundle();

    expect(policyCalls.count).toBe(1);
    expect(result).toEqual(
      ok({ hash: 'sha256:' + 'b'.repeat(64), text: 'rule one\nrule two\nstyle' }),
    );
  });
});

describe('createEvalBridges', () => {
  it('builds every evaluation port from one set of dependencies', () => {
    const bridges = createEvalBridges({
      ctx: TEST_CONTEXT,
      retrieval: {
        forSandbox: () => ({ retrieve: () => Promise.resolve(ok({ hits: [] })) }),
        forGate: () => ({ retrieve: () => Promise.resolve(ok({ hits: [] })) }),
      },
      git: { readFileAtCommit: () => Promise.resolve(ok('')) },
      policy: { bundleFor: () => Promise.resolve(err(appError('unavailable', 'none'))) },
      policyInput: { bundleKeys: [], touchedPaths: [], labels: [] },
      scopes: [],
      classificationCeiling: 'public',
      countTokens: () => 0,
      router: new FakeRouter(),
      profiles: new FakeCatalog(),
      routerScope: SCOPE,
      golden: { draft: () => Promise.resolve(ok(null)) },
      drafted: { has: () => Promise.resolve(ok(false)) },
      clock: new TestClock(),
      probeStratum: 'current',
    });

    expect(Object.keys(bridges).sort()).toEqual([
      'answerModel',
      'armContext',
      'judge',
      'profileAvailability',
      'tuning',
    ]);
  });
});
