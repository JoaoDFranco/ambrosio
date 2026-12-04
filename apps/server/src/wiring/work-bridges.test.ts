// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  CompiledContext,
  ProposalCandidate,
  RetrievalHit,
  RetrievalQuery,
  RetrievalResult,
  StepContextRequest,
} from '@ambrosio/app-knowledge';
import { buildProposal, testUuid } from '@ambrosio/app-knowledge/testing';
import type { PolicyBundleForInput } from '@ambrosio/app-packs';
import type { ContextCompilerPort } from '@ambrosio/app-work';
import { appError, err, hashPayload, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import type { ContextManifestV2, PolicyBundle } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TEST_CONTEXT } from './test-support.js';
import {
  ChangesetWatermarkSource,
  KnowledgeLookupBridge,
  ProjectPolicyLookup,
  RunContextBridge,
  brainHitRef,
  contextPackPath,
  createWorkBridges,
  type DecisionCandidateBuilder,
  type IntakeLookupOptions,
  type ProjectPolicyInputs,
  type RunContextRequestSource,
} from './work-bridges.js';

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

describe('ChangesetWatermarkSource', () => {
  it('reads the watermark once under the caller context', async () => {
    const calls: UseCaseContext[] = [];
    const source = new ChangesetWatermarkSource({
      currentWatermark: (ctx) => {
        calls.push(ctx);
        return Promise.resolve(ok(42));
      },
    });

    expect(await source.current(TEST_CONTEXT)).toEqual(ok(42));
    expect(calls).toEqual([TEST_CONTEXT]);
  });

  it('returns a changeset failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the changeset store is down');
    const failing = new ChangesetWatermarkSource({
      currentWatermark: () => Promise.resolve(err(failure)),
    });
    const throwing = new ChangesetWatermarkSource({
      currentWatermark: () => Promise.reject(new Error('crash')),
    });

    expect(await failing.current(TEST_CONTEXT)).toEqual(err(failure));
    const thrown = await throwing.current(TEST_CONTEXT);
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

function retrievalHit(overrides: Partial<RetrievalHit> = {}): RetrievalHit {
  return {
    unitKey: 'retention',
    rev: 3,
    unitId: testUuid(7),
    status: 'accepted',
    confidence: 'supported',
    machineOnly: false,
    disputed: false,
    stale: false,
    contradictsLabel: false,
    scoreTrace: {
      ranks: { lexical: 1, structural: null, vector: null },
      fusedScore: 0.8,
      rerankScore: null,
      hopPath: [],
      filtersPassed: [],
      activityFactor: 1,
      anchoredCommitCount28d: 0,
      confidenceMethod: 'calibrated-band',
      calibrationVersion: 0,
      originBrain: 'personal',
    },
    workspaceId: 'workspace-1',
    classification: 'internal',
    statement: 'Audit rows are kept for 30 days.',
    concepts: [],
    successor: null,
    originBrain: null,
    anchors: [],
    ...overrides,
  };
}

function retrievalResult(hits: readonly RetrievalHit[]): RetrievalResult {
  return {
    hits,
    watermark: 5,
    cacheHit: false,
    degradedChannels: [],
    shaped: {
      cacheKey: 'key',
      lex: [],
      vec: [],
      concepts: [],
      asOf: { iso: '2026-03-02T00:00:00.000Z', precision: 'instant', source: 'clock' },
    },
  };
}

const LOOKUP_OPTIONS: IntakeLookupOptions = {
  scopes: ['personal'],
  classificationCeiling: 'internal',
  limit: 8,
};

const DECISION_CANDIDATE: ProposalCandidate = {
  origin: { key: 'intake-1' },
  proposal: buildProposal({
    id: testUuid(2),
    op: 'ADD',
    payload: { statement: 'Retention is 30 days.' },
    targetKey: 'retention',
  }),
};

type LookupHarness = {
  readonly bridge: KnowledgeLookupBridge;
  readonly queries: { ctx: UseCaseContext; query: RetrievalQuery }[];
  readonly proposed: { ctx: UseCaseContext; candidate: ProposalCandidate }[];
  readonly built: unknown[];
};

function buildLookup(
  retrieved: Result<RetrievalResult>,
  options: IntakeLookupOptions = LOOKUP_OPTIONS,
  proposed: Result<string> = ok('proposal-1'),
): LookupHarness {
  const queries: LookupHarness['queries'] = [];
  const proposals: LookupHarness['proposed'] = [];
  const built: unknown[] = [];
  const candidates: DecisionCandidateBuilder = {
    candidateFor: (_ctx, input) => {
      built.push(input);
      return ok(DECISION_CANDIDATE);
    },
  };
  const bridge = new KnowledgeLookupBridge(
    {
      retrieval: {
        retrieve: (ctx, query) => {
          queries.push({ ctx, query });
          return Promise.resolve(retrieved);
        },
      },
      knowledge: {
        propose: (ctx, candidate) => {
          proposals.push({ ctx, candidate });
          return Promise.resolve(proposed);
        },
      },
      changesets: { currentWatermark: () => Promise.resolve(ok(9)) },
      candidates,
    },
    options,
  );
  return { bridge, queries, proposed: proposals, built };
}

describe('KnowledgeLookupBridge', () => {
  it('runs one retrieval over the keys and code areas within the configured scope', async () => {
    const h = buildLookup(ok(retrievalResult([])));

    await h.bridge.lookup(TEST_CONTEXT, { keys: ['PROJ-1', 'billing'], codeAreas: ['invoices'] });

    expect(h.queries).toEqual([
      {
        ctx: TEST_CONTEXT,
        query: {
          text: 'PROJ-1 billing invoices',
          scopes: ['personal'],
          classificationCeiling: 'internal',
          limit: 8,
        },
      },
    ]);
  });

  it('leaves the limit out of the query when none is configured', async () => {
    const h = buildLookup(ok(retrievalResult([])), {
      scopes: ['personal'],
      classificationCeiling: 'public',
    });

    await h.bridge.lookup(TEST_CONTEXT, { keys: ['PROJ-1'], codeAreas: [] });

    expect(h.queries[0]?.query).toEqual({
      text: 'PROJ-1',
      scopes: ['personal'],
      classificationCeiling: 'public',
    });
  });

  it('maps each hit to a revision-pinned reference with a content hash', async () => {
    const hit = retrievalHit();
    const h = buildLookup(ok(retrievalResult([hit])));

    const result = await h.bridge.lookup(TEST_CONTEXT, { keys: ['PROJ-1'], codeAreas: [] });

    expect(result).toEqual(
      ok([
        {
          ref: 'retention@r3',
          summary: 'Audit rows are kept for 30 days.',
          classification: 'internal',
          resultHash: hashPayload({
            unitKey: 'retention',
            rev: 3,
            statement: 'Audit rows are kept for 30 days.',
          }),
          conflictsWithTicket: false,
        },
      ]),
    );
    expect(brainHitRef(hit)).toBe('retention@r3');
  });

  it('hashes a changed statement or revision differently', async () => {
    const h = buildLookup(
      ok(
        retrievalResult([
          retrievalHit(),
          retrievalHit({ rev: 4 }),
          retrievalHit({ statement: 'Audit rows are kept for 90 days.' }),
        ]),
      ),
    );

    const result = await h.bridge.lookup(TEST_CONTEXT, { keys: ['PROJ-1'], codeAreas: [] });

    const hashes = result.ok ? result.value.map((hit) => hit.resultHash) : [];
    expect(new Set(hashes).size).toBe(3);
  });

  it('flags a hit the brain marks as disputed or contradicted', async () => {
    const h = buildLookup(
      ok(
        retrievalResult([
          retrievalHit({ unitKey: 'plain' }),
          retrievalHit({ unitKey: 'disputed', disputed: true }),
          retrievalHit({ unitKey: 'contradicted', contradictsLabel: true }),
        ]),
      ),
    );

    const result = await h.bridge.lookup(TEST_CONTEXT, { keys: ['PROJ-1'], codeAreas: [] });

    expect(result.ok && result.value.map((hit) => hit.conflictsWithTicket)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('returns a retrieval failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the index is rebuilding');
    const failing = buildLookup(err(failure));
    const throwing = new KnowledgeLookupBridge(
      {
        retrieval: { retrieve: () => Promise.reject(new Error('crash')) },
        knowledge: { propose: () => Promise.resolve(ok('proposal-1')) },
        changesets: { currentWatermark: () => Promise.resolve(ok(1)) },
        candidates: { candidateFor: () => ok(DECISION_CANDIDATE) },
      },
      LOOKUP_OPTIONS,
    );

    expect(await failing.bridge.lookup(TEST_CONTEXT, { keys: [], codeAreas: [] })).toEqual(
      err(failure),
    );
    const thrown = await throwing.lookup(TEST_CONTEXT, { keys: [], codeAreas: [] });
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });

  it('proposes an answered question once and returns the proposal id', async () => {
    const h = buildLookup(ok(retrievalResult([])));
    const decision = { intakeRunId: 'intake-1', question: 'How long?', answer: '30 days' };

    const result = await h.bridge.proposeDecision(TEST_CONTEXT, decision);

    expect(h.built).toEqual([decision]);
    expect(h.proposed).toEqual([{ ctx: TEST_CONTEXT, candidate: DECISION_CANDIDATE }]);
    expect(result).toEqual(ok({ proposalId: 'proposal-1' }));
  });

  it('returns a proposal failure unchanged', async () => {
    const failure = appError('conflict', 'the proposal changes nothing that is already known');
    const h = buildLookup(ok(retrievalResult([])), LOOKUP_OPTIONS, err(failure));

    const result = await h.bridge.proposeDecision(TEST_CONTEXT, {
      intakeRunId: 'intake-1',
      question: 'How long?',
      answer: '30 days',
    });

    expect(result).toEqual(err(failure));
  });

  it('does not propose when the candidate cannot be built', async () => {
    const failure = appError('validation_failed', 'the answer is empty');
    const proposed: unknown[] = [];
    const bridge = new KnowledgeLookupBridge(
      {
        retrieval: { retrieve: () => Promise.resolve(ok(retrievalResult([]))) },
        knowledge: {
          propose: (_ctx, candidate) => {
            proposed.push(candidate);
            return Promise.resolve(ok('proposal-1'));
          },
        },
        changesets: { currentWatermark: () => Promise.resolve(ok(1)) },
        candidates: { candidateFor: () => err(failure) },
      },
      LOOKUP_OPTIONS,
    );

    const result = await bridge.proposeDecision(TEST_CONTEXT, {
      intakeRunId: 'intake-1',
      question: 'How long?',
      answer: '',
    });

    expect(result).toEqual(err(failure));
    expect(proposed).toEqual([]);
  });

  it('reads the brain watermark from the changeset service', async () => {
    const h = buildLookup(ok(retrievalResult([])));

    expect(await h.bridge.watermark(TEST_CONTEXT)).toEqual(ok(9));
  });
});

const RUN_INPUT: Parameters<ContextCompilerPort['compile']>[1] = {
  runId: 'run-1',
  stepId: 'step-1',
  workItemId: 'work-1',
  role: 'writer',
  instructions: ['keep the diff small'],
  excludeWriterRationale: false,
  pinnedWatermark: 5,
};

function manifest(overrides: Partial<ContextManifestV2> = {}): ContextManifestV2 {
  return {
    stepId: 'step-1',
    workItemId: 'work-1',
    budgetTokens: 1000,
    usedTokens: 120,
    maxUnits: 10,
    changesetWatermark: 5,
    asOf: '2026-03-02T00:00:00.000Z',
    baseCommit: null,
    federatedBrainsMounted: [],
    subQueries: [],
    coverage: { ratio: 1, matchedConcepts: [], missingConcepts: [] },
    changesSinceLastRun: [],
    items: [],
    exclusions: { restricted: 0 },
    hash: SHA_A,
    ...overrides,
  };
}

function stepRequest(): StepContextRequest {
  return {
    stepId: 'step-1',
    workItemId: 'work-1',
    agentKey: 'writer',
    modelClass: 'writer',
    taskSpec: 'Keep audit rows for 30 days.',
    dossierParts: [],
    artifacts: [],
    policyBundle: { hash: SHA_B, text: 'rules', lockedT1: [] },
    rubrics: [],
    skills: [],
    query: { text: 'audit rows', scopes: ['personal'] },
  };
}

describe('RunContextBridge', () => {
  type Harness = {
    readonly bridge: RunContextBridge;
    readonly requested: { ctx: UseCaseContext; input: unknown }[];
    readonly compiled: { ctx: UseCaseContext; request: StepContextRequest }[];
  };

  function build(
    compile: () => Promise<Result<CompiledContext>>,
    request: Result<StepContextRequest> = ok(stepRequest()),
  ): Harness {
    const requested: Harness['requested'] = [];
    const compiled: Harness['compiled'] = [];
    const requests: RunContextRequestSource = {
      requestFor: (ctx, input) => {
        requested.push({ ctx, input });
        return Promise.resolve(request);
      },
    };
    const bridge = new RunContextBridge(
      {
        compile: (ctx, next) => {
          compiled.push({ ctx, request: next });
          return compile();
        },
      },
      requests,
    );
    return { bridge, requested, compiled };
  }

  it('compiles the requested context once and returns the manifest, hashes and pack file', async () => {
    const rendered = '# Context\n- retention@r3 Audit rows are kept for 30 days.\n';
    const h = build(() => Promise.resolve(ok({ manifest: manifest(), blocks: [], rendered })));

    const result = await h.bridge.compile(TEST_CONTEXT, RUN_INPUT);

    expect(h.requested).toEqual([{ ctx: TEST_CONTEXT, input: RUN_INPUT }]);
    expect(h.compiled).toEqual([{ ctx: TEST_CONTEXT, request: stepRequest() }]);
    expect(result).toEqual(
      ok({
        manifest: manifest(),
        manifestSha256: SHA_A,
        policyBundleHash: SHA_B,
        brainWatermark: 5,
        file: {
          path: 'context/step-1/context-pack.md',
          sha256: `sha256:${sha256Hex(rendered)}`,
          content: rendered,
        },
      }),
    );
  });

  it('names the pack file after the step', () => {
    expect(contextPackPath('step-9')).toBe('context/step-9/context-pack.md');
  });

  it('reports the watermark the manifest records', async () => {
    const h = build(() =>
      Promise.resolve(
        ok({ manifest: manifest({ changesetWatermark: 11 }), blocks: [], rendered: 'pack' }),
      ),
    );

    const result = await h.bridge.compile(TEST_CONTEXT, RUN_INPUT);

    expect(result.ok && result.value.brainWatermark).toBe(11);
  });

  it('does not compile when the request cannot be gathered', async () => {
    const failure = appError('not_found', 'work item not found');
    const h = build(
      () => Promise.resolve(ok({ manifest: manifest(), blocks: [], rendered: '' })),
      err(failure),
    );

    const result = await h.bridge.compile(TEST_CONTEXT, RUN_INPUT);

    expect(result).toEqual(err(failure));
    expect(h.compiled).toEqual([]);
  });

  it('returns a compile refusal unchanged and wraps a thrown failure', async () => {
    const refusal = appError(
      'forbidden',
      'the task spec and the policy bundle must be allowed in prompts',
    );
    const refused = build(() => Promise.resolve(err(refusal)));
    const thrown = build(() => Promise.reject(new Error('crash')));

    expect(await refused.bridge.compile(TEST_CONTEXT, RUN_INPUT)).toEqual(err(refusal));
    const wrapped = await thrown.bridge.compile(TEST_CONTEXT, RUN_INPUT);
    expect(!wrapped.ok && wrapped.error.code).toBe('external_failed');
  });
});

describe('ProjectPolicyLookup', () => {
  const policyInput: PolicyBundleForInput = {
    bundleKeys: ['security'],
    repo: 'acme/app',
    touchedPaths: [],
    labels: [],
  };
  const bundle: PolicyBundle = {
    bundleHash: SHA_B,
    rules: ['no-secrets'],
    brainlifts: [],
    conventions: [],
  };

  it('compiles the bundle for the project input and returns its hash', async () => {
    const inputCalls: { ctx: UseCaseContext; projectId: string }[] = [];
    const bundleCalls: { ctx: UseCaseContext; input: PolicyBundleForInput }[] = [];
    const inputs: ProjectPolicyInputs = {
      inputFor: (ctx, projectId) => {
        inputCalls.push({ ctx, projectId });
        return Promise.resolve(ok(policyInput));
      },
    };
    const lookup = new ProjectPolicyLookup(
      {
        bundleFor: (ctx, input) => {
          bundleCalls.push({ ctx, input });
          return Promise.resolve(ok(bundle));
        },
      },
      inputs,
    );

    const result = await lookup.bundleHash(TEST_CONTEXT, 'project-1');

    expect(inputCalls).toEqual([{ ctx: TEST_CONTEXT, projectId: 'project-1' }]);
    expect(bundleCalls).toEqual([{ ctx: TEST_CONTEXT, input: policyInput }]);
    expect(result).toEqual(ok(SHA_B));
  });

  it('does not compile when the project input is missing', async () => {
    const failure = appError('not_found', 'project not found');
    const compiled: unknown[] = [];
    const lookup = new ProjectPolicyLookup(
      {
        bundleFor: (_ctx, input) => {
          compiled.push(input);
          return Promise.resolve(ok(bundle));
        },
      },
      { inputFor: () => Promise.resolve(err(failure)) },
    );

    expect(await lookup.bundleHash(TEST_CONTEXT, 'missing')).toEqual(err(failure));
    expect(compiled).toEqual([]);
  });

  it('returns a compile failure unchanged and wraps a thrown one', async () => {
    const failure = appError('precondition_failed', 'a bundle key is unknown');
    const failing = new ProjectPolicyLookup(
      { bundleFor: () => Promise.resolve(err(failure)) },
      { inputFor: () => Promise.resolve(ok(policyInput)) },
    );
    const throwing = new ProjectPolicyLookup(
      { bundleFor: () => Promise.reject(new Error('crash')) },
      { inputFor: () => Promise.resolve(ok(policyInput)) },
    );

    expect(await failing.bundleHash(TEST_CONTEXT, 'project-1')).toEqual(err(failure));
    const thrown = await throwing.bundleHash(TEST_CONTEXT, 'project-1');
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

describe('createWorkBridges', () => {
  it('builds the watermark, knowledge lookup, context compiler and policy lookup ports', () => {
    const bridges = createWorkBridges({
      retrieval: { retrieve: () => Promise.resolve(ok(retrievalResult([]))) },
      knowledge: { propose: () => Promise.resolve(ok('proposal-1')) },
      changesets: { currentWatermark: () => Promise.resolve(ok(1)) },
      compiler: { compile: () => Promise.resolve(err(appError('not_found', 'none'))) },
      policy: { bundleFor: () => Promise.resolve(err(appError('not_found', 'none'))) },
      decisions: { candidateFor: () => ok(DECISION_CANDIDATE) },
      runContext: { requestFor: () => Promise.resolve(ok(stepRequest())) },
      policyInputs: { inputFor: () => Promise.resolve(err(appError('not_found', 'none'))) },
      intakeLookup: LOOKUP_OPTIONS,
    });

    expect(Object.keys(bridges).sort()).toEqual([
      'contextCompiler',
      'knowledgeLookup',
      'policyLookup',
      'watermark',
    ]);
  });
});
