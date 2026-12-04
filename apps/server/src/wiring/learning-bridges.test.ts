// SPDX-License-Identifier: Apache-2.0
import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ProposalCandidate, SubmitOutcome } from '@ambrosio/app-knowledge';
import { buildProposal, testUuid } from '@ambrosio/app-knowledge/testing';
import type { StudyItemRequest } from '@ambrosio/app-learning';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  OutboxDraftBridge,
  RouterLearningModelJobs,
  StudyItemBridge,
  ValidatedProposalSink,
  createLearningBridges,
  type BagReferenceRecorder,
  type OutboxDrafter,
  type ProposalCandidateBuilder,
  type StudyPlanner,
  type ValidatedProposalSinkDeps,
} from './learning-bridges.js';
import { FakeRouter, TEST_CONTEXT, batchResult } from './test-support.js';

const SCOPE = {
  budgetWindow: '2026-03-02',
  containsCode: false,
  classification: 'internal',
} as const;
const REQUEST = {
  job: 'retrospective',
  input: { workItem: 'w-1' },
  inputHash: 'sha256:' + 'd'.repeat(64),
};
const TX: Tx = { __brand: 'Tx' };

describe('RouterLearningModelJobs', () => {
  it('makes one background router call under the caller context and returns the output', async () => {
    const router = new FakeRouter(batchResult({ output: { summary: 'done' } }));

    const result = await new RouterLearningModelJobs(router, SCOPE).run(TEST_CONTEXT, REQUEST);

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.ctx).toBe(TEST_CONTEXT);
    expect(router.calls[0]?.job).toEqual({
      lane: 'background',
      jobType: 'retrospective',
      input: { workItem: 'w-1' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: '2026-03-02',
      params: { inputHash: REQUEST.inputHash },
    });
    expect(result).toEqual(ok({ summary: 'done' }));
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('budget_exceeded', 'no budget');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('crash'));

    const first = await new RouterLearningModelJobs(failing, SCOPE).run(TEST_CONTEXT, REQUEST);
    const second = await new RouterLearningModelJobs(throwing, SCOPE).run(TEST_CONTEXT, REQUEST);

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('OutboxDraftBridge', () => {
  const input = {
    destination: { type: 'dm', to: 'self' },
    source: { kind: 'digest', id: 'digest-1' },
    text: 'Your digest is ready.',
  } as const;

  it('drafts once under the caller context without blocks and returns the draft id', async () => {
    const calls: { ctx: UseCaseContext; input: unknown }[] = [];
    const outbox: OutboxDrafter = {
      draft: (ctx, draft) => {
        calls.push({ ctx, input: draft });
        return Promise.resolve(ok({ id: 'draft-7' }));
      },
    };

    const result = await new OutboxDraftBridge(outbox).createDraft(TX, TEST_CONTEXT, input);

    expect(calls).toEqual([
      {
        ctx: TEST_CONTEXT,
        input: {
          destination: { type: 'dm', to: 'self' },
          text: 'Your digest is ready.',
          blocks: null,
          source: { kind: 'digest', id: 'digest-1' },
        },
      },
    ]);
    expect(result).toEqual(ok({ draftId: 'draft-7' }));
  });

  it('returns an outbox failure unchanged and wraps a thrown one', async () => {
    const failure = appError('validation_failed', 'the text holds a secret');
    const failing = new OutboxDraftBridge({ draft: () => Promise.resolve(err(failure)) });
    const throwing = new OutboxDraftBridge({ draft: () => Promise.reject(new Error('crash')) });

    const first = await failing.createDraft(TX, TEST_CONTEXT, input);
    const second = await throwing.createDraft(TX, TEST_CONTEXT, input);

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('StudyItemBridge', () => {
  const request: StudyItemRequest = {
    topic: 'retention windows',
    reason: 'the digest flagged a gap',
    source: { digestId: 'digest-1', itemId: 'item-2' },
  };

  it('adds one item through the planner under the caller context and returns its id', async () => {
    const calls: { ctx: UseCaseContext; input: StudyItemRequest }[] = [];
    const planner: StudyPlanner = {
      addItem: (ctx, input) => {
        calls.push({ ctx, input });
        return Promise.resolve(ok({ id: 'study-9' }));
      },
    };

    const result = await new StudyItemBridge(planner).add(TX, TEST_CONTEXT, request);

    expect(calls).toEqual([{ ctx: TEST_CONTEXT, input: request }]);
    expect(result).toEqual(ok({ studyItemId: 'study-9' }));
  });

  it('returns a planner failure unchanged and wraps a thrown one', async () => {
    const failure = appError('conflict', 'the item exists');
    const failing = new StudyItemBridge({ addItem: () => Promise.resolve(err(failure)) });
    const throwing = new StudyItemBridge({ addItem: () => Promise.reject(new Error('crash')) });

    const first = await failing.add(TX, TEST_CONTEXT, request);
    const second = await throwing.add(TX, TEST_CONTEXT, request);

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('ValidatedProposalSink', () => {
  const tableIntent = {
    kind: 'ku_create',
    target: 'retention',
    rationale: 'seen in review',
  } as const;
  const bagIntent = {
    kind: 'bag_reference',
    bag: 'writer',
    statement: 'Prefer small diffs.',
  } as const;
  const candidate: ProposalCandidate = {
    origin: { key: 'origin-1' },
    proposal: buildProposal({
      id: testUuid(1),
      op: 'ADD',
      payload: { statement: 'Retention is 30 days.' },
      targetKey: 'retention',
    }),
  };

  type Harness = {
    readonly sink: ValidatedProposalSink;
    readonly submitted: { ctx: UseCaseContext; candidate: ProposalCandidate }[];
    readonly decisions: { ctx: UseCaseContext; id: string; decision: unknown }[];
    readonly built: unknown[];
    readonly bagCalls: unknown[];
  };

  function build(
    outcome: Result<SubmitOutcome>,
    overrides: Partial<ValidatedProposalSinkDeps> = {},
  ): Harness {
    const submitted: Harness['submitted'] = [];
    const decisions: Harness['decisions'] = [];
    const built: unknown[] = [];
    const bagCalls: unknown[] = [];
    const candidates: ProposalCandidateBuilder = {
      candidateFor: (_ctx, input) => {
        built.push(input);
        return ok(candidate);
      },
    };
    const bagReferences: BagReferenceRecorder = {
      record: (_ctx, input) => {
        bagCalls.push(input);
        return Promise.resolve(ok({ id: 'bag-ref-1' }));
      },
    };
    const sink = new ValidatedProposalSink({
      pipeline: {
        submit: (ctx, next) => {
          submitted.push({ ctx, candidate: next });
          return Promise.resolve(outcome);
        },
      },
      knowledge: {
        decideProposal: (ctx, id, decision) => {
          decisions.push({ ctx, id, decision });
          return Promise.resolve(
            ok({
              proposalId: id,
              status: 'rejected' as const,
              revisionId: null,
              unitKey: 'retention',
              changesetId: null,
            }),
          );
        },
      },
      candidates,
      bagReferences,
      ...overrides,
    });
    return { sink, submitted, decisions, built, bagCalls };
  }

  it('submits the built candidate to the pipeline once and reports the staged proposal', async () => {
    const h = build(ok({ status: 'staged', proposalId: 'proposal-1', classification: 'ADD' }));

    const result = await h.sink.submit(TX, TEST_CONTEXT, {
      intent: tableIntent,
      origin: 'machine',
    });

    expect(h.built).toEqual([{ intent: tableIntent, origin: 'machine' }]);
    expect(h.submitted).toEqual([{ ctx: TEST_CONTEXT, candidate }]);
    expect(h.bagCalls).toEqual([]);
    expect(result).toEqual(
      ok({
        proposalId: 'proposal-1',
        intent: tableIntent,
        origin: 'machine',
        route: 'proposal_table',
      }),
    );
  });

  it('records a bag reference with the bag service and never reaches the pipeline', async () => {
    const h = build(ok({ status: 'noop' }));

    const result = await h.sink.submit(TX, TEST_CONTEXT, { intent: bagIntent, origin: 'human' });

    expect(h.bagCalls).toEqual([{ intent: bagIntent, origin: 'human' }]);
    expect(h.submitted).toEqual([]);
    expect(result).toEqual(
      ok({ proposalId: 'bag-ref-1', intent: bagIntent, origin: 'human', route: 'bag_service' }),
    );
  });

  it('turns a discarded or unchanged outcome into the error the knowledge service uses', async () => {
    const discarded = await build(
      ok({ status: 'discarded', reasons: ['quote hash differs'] }),
    ).sink.submit(TX, TEST_CONTEXT, { intent: tableIntent, origin: 'machine' });
    const unchanged = await build(ok({ status: 'noop' })).sink.submit(TX, TEST_CONTEXT, {
      intent: tableIntent,
      origin: 'machine',
    });

    expect(!discarded.ok && discarded.error.code).toBe('validation_failed');
    expect(!discarded.ok && discarded.error.details).toEqual({
      reason: 'proposal_discarded',
      reasons: ['quote hash differs'],
    });
    expect(!unchanged.ok && unchanged.error.code).toBe('conflict');
  });

  it('returns a pipeline failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the pipeline is busy');
    const failing = build(err(failure));
    const throwing = build(ok({ status: 'noop' }), {
      pipeline: { submit: () => Promise.reject(new Error('crash')) },
    });

    const first = await failing.sink.submit(TX, TEST_CONTEXT, {
      intent: tableIntent,
      origin: 'machine',
    });
    const second = await throwing.sink.submit(TX, TEST_CONTEXT, {
      intent: tableIntent,
      origin: 'machine',
    });

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });

  it('stops at a failed candidate build without calling the pipeline', async () => {
    const failure = appError('validation_failed', 'the intent has no evidence');
    const h = build(ok({ status: 'noop' }), {
      candidates: { candidateFor: () => err(failure) },
    });

    const result = await h.sink.submit(TX, TEST_CONTEXT, {
      intent: tableIntent,
      origin: 'machine',
    });

    expect(result).toEqual(err(failure));
    expect(h.submitted).toEqual([]);
  });

  it('forwards a decision to the knowledge service without an approval', async () => {
    const h = build(ok({ status: 'noop' }));

    const accepted = await h.sink.decide(TX, TEST_CONTEXT, {
      proposalId: 'proposal-1',
      decision: 'accept',
    });
    const rejected = await h.sink.decide(TX, TEST_CONTEXT, {
      proposalId: 'proposal-2',
      decision: 'reject',
    });

    expect(h.decisions).toEqual([
      { ctx: TEST_CONTEXT, id: 'proposal-1', decision: { kind: 'accept' } },
      { ctx: TEST_CONTEXT, id: 'proposal-2', decision: { kind: 'reject' } },
    ]);
    expect(accepted).toEqual(ok(undefined));
    expect(rejected).toEqual(ok(undefined));
  });

  it('returns the approval refusal of the knowledge service unchanged', async () => {
    const refusal = appError('approval_required', 'an accept needs an approval');
    const h = build(ok({ status: 'noop' }), {
      knowledge: { decideProposal: () => Promise.resolve(err(refusal)) },
    });

    const result = await h.sink.decide(TX, TEST_CONTEXT, {
      proposalId: 'proposal-1',
      decision: 'accept',
    });

    expect(result).toEqual(err(refusal));
  });
});

describe('createLearningBridges', () => {
  it('builds the model job, outbox draft, study item and proposal ports', () => {
    const bridges = createLearningBridges({
      router: new FakeRouter(),
      jobScope: SCOPE,
      outbox: { draft: () => Promise.resolve(ok({ id: 'draft-1' })) },
      planner: { addItem: () => Promise.resolve(ok({ id: 'study-1' })) },
      proposals: {
        pipeline: { submit: () => Promise.resolve(ok({ status: 'noop' })) },
        knowledge: { decideProposal: () => Promise.resolve(err(appError('not_found', 'none'))) },
        candidates: { candidateFor: () => err(appError('validation_failed', 'none')) },
        bagReferences: { record: () => Promise.resolve(ok({ id: 'bag-1' })) },
      },
    });

    expect(Object.keys(bridges).sort()).toEqual([
      'modelJobs',
      'outboxDrafts',
      'proposals',
      'studyItems',
    ]);
  });
});
